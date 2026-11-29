// r230 Pulse publishing queue: controlled cycles (max 3), durable, idempotent, all four categories. All upstream data here is MOCK.
import test from 'node:test'; import assert from 'node:assert/strict';
import { WebSocketServer, WebSocket } from 'ws';
import { createPulseQueue, createMemoryPulseStore, createPgPulseStore, selectBatch, fromActivity } from '../src/pulse-queue.js';
import { createPulseActivity } from '../src/pulse-act.js';
import { createTokLive } from '../src/tok-live.js';

const NOW = 1_700_000_000_000;
const clock = () => { let t = NOW; return { now: () => t, tick: ms => { t += ms; } }; };
const ev = (n, o = {}) => ({ id: 'e' + n, cat: 'token', cls: 'trade', mag: 1000 + n, at: NOW - 1000 * (100 - n), payload: { type: 'trade', n }, ...o });
const mkq = (o = {}) => { const c = clock(), pubs = [], store = o.store || createMemoryPulseStore();
  const q = createPulseQueue({ store, now: c.now, setTimeoutImpl: () => 0, onPublish: (p, n) => pubs.push([n, p]), ...o }); return { q, c, pubs, store }; };

test('three qualifying events publish in one cycle; two publish two; one publishes one; none publishes nothing (never filled up)', async () => {
  for (const [n, want] of [[3, 3], [2, 2], [1, 1], [0, 0]]) {
    const { q, pubs } = mkq(); await q.start(); for (let i = 0; i < n; i++) q.enqueue(ev(i));
    const r = await q.runCycle(); assert.equal(r.length, want, n + ' qualifying -> ' + want); assert.equal(pubs.length, want ? 1 : 0);
    assert.equal(q.stats().queued, 0);
  }
});

test('five qualifying events: three are published first, two stay queued and go out in the next cycle (not discarded)', async () => {
  const { q } = mkq(); await q.start(); for (let i = 0; i < 5; i++) q.enqueue(ev(i));
  const a = await q.runCycle(); assert.equal(a.length, 3); assert.equal(q.stats().queued, 2);
  const b = await q.runCycle(); assert.equal(b.length, 2); assert.equal(q.stats().queued, 0);
  const all = [...a, ...b].map(p => p.id); assert.equal(new Set(all).size, 5, 'every event published exactly once');
  assert.equal((await q.runCycle()).length, 0);
});

test('duplicate events are never published twice (queued, already published, repeated)', async () => {
  const { q } = mkq(); await q.start();
  assert.equal(q.enqueue(ev(1)), true); assert.equal(q.enqueue(ev(1)), false);
  await q.runCycle(); assert.equal(q.enqueue(ev(1)), false, 'already published');
  assert.equal((await q.runCycle()).length, 0);
  assert.ok(q.stats().dup >= 2);
});

test('events survive a backend restart: the queue is reloaded, published posts are not published again and are replayed', async () => {
  const store = createMemoryPulseStore(); const A = mkq({ store }); await A.q.start();
  for (let i = 0; i < 5; i++) A.q.enqueue(ev(i)); await A.q.flush();
  const first = await A.q.runCycle(); assert.equal(first.length, 3);
  /* restart: a new queue on the same store; the data source also returns two of the already published trades again */
  const B = mkq({ store }); B.q.enqueue(ev(0)); B.q.enqueue(ev(4)); await B.q.start(); await B.q.flush();
  assert.equal(B.q.stats().queued, 2, 'the two unpublished events are back');
  assert.deepEqual(B.q.recent().map(p => p.id).sort(), first.map(p => p.id).sort(), 'recent published posts reloaded for replay');
  const second = await B.q.runCycle();
  assert.equal(second.length, 2); assert.equal(new Set([...first, ...second].map(p => p.id)).size, 5, 'no duplicate, nothing lost');
  assert.equal(B.q.stats().queued, 0);
});

test('an event the store already published is dropped even when it is older than the replay window', async () => {
  const store = createMemoryPulseStore(); const A = mkq({ store, keepPublished: 1 }); await A.q.start();
  for (let i = 0; i < 6; i++) { A.q.enqueue(ev(i)); await A.q.runCycle(); }
  const B = mkq({ store, keepPublished: 1 }); await B.q.start();
  assert.equal(B.q.enqueue(ev(0)), true, 'not in the small replay window...'); await B.q.flush();
  assert.equal(B.q.stats().queued, 0, '...but the store knows it: dropped');
  assert.equal((await B.q.runCycle()).length, 0);
});

test('ranking: largest trades, then realized, then unrealized milestones; one slot each for the best of every category first; chronological output', () => {
  const E = [
    ev(1, { cat: 'token', cls: 'unrealized', mag: 9000, at: NOW - 10 }), ev(2, { cat: 'token', cls: 'realized', mag: 800, at: NOW - 20 }),
    ev(3, { cat: 'token', cls: 'trade', mag: 700, at: NOW - 30 }), ev(4, { cat: 'perp', cls: 'trade', mag: 90000, at: NOW - 40 }),
    ev(5, { cat: 'stock', cls: 'trade', mag: 20000, at: NOW - 50 }), ev(6, { cat: 'prediction', cls: 'trade', mag: 600, at: NOW - 60 }) ];
  const pick = selectBatch(E, { max: 3 });
  assert.deepEqual(pick.map(x => x.id), ['e5', 'e4', 'e3'], 'best trade of three different categories, oldest first');
  const only = selectBatch(E.filter(x => x.cat === 'token'), { max: 3 });
  assert.deepEqual(only.map(x => x.id).sort(), ['e1', 'e2', 'e3'], 'with one category the plain ranking applies');
  const big = selectBatch([ev(1, { cls: 'unrealized', mag: 99999 }), ev(2, { cls: 'realized', mag: 600 }), ev(3, { cls: 'trade', mag: 500 }), ev(4, { cls: 'trade', mag: 900 })], { max: 2 });
  assert.deepEqual(big.map(x => x.id).sort(), ['e3', 'e4'], 'trades outrank milestones; milestones outrank nothing else');
});

test('expired events (older than maxAge) are dropped; a full cycle never expires anything', async () => {
  const { q, c } = mkq({ maxAgeMs: 3600000 }); await q.start();
  for (let i = 0; i < 4; i++) q.enqueue(ev(i, { at: c.now() }));
  assert.equal(q.enqueue(ev(9, { at: c.now() - 7200000 })), false, 'already stale');
  await q.runCycle(); assert.equal(q.stats().queued, 1, 'the 4th waits');
  c.tick(2 * 3600000); await q.runCycle(); assert.equal(q.stats().expired, 1);
});

test('scheduler: every 3 minutes, 5 minutes while the backlog is large; configurable', async () => {
  const timers = []; const c = clock();
  const q = createPulseQueue({ store: createMemoryPulseStore(), now: c.now, setTimeoutImpl: (f, ms) => { timers.push(ms); return { unref() {} }; }, highBacklog: 6 });
  await q.start(); assert.equal(timers[0], 180000, 'default 3 minutes');
  for (let i = 0; i < 12; i++) q.enqueue(ev(i)); await q.runCycle();
  assert.equal(q.stats().intervalMs, 300000, '9 left (>= 6) -> next cycle in 5 minutes');
  await q.runCycle(); await q.runCycle(); await q.runCycle(); assert.equal(q.stats().intervalMs, 180000, 'backlog gone -> back to 3 minutes');
  const q2 = createPulseQueue({ store: createMemoryPulseStore(), now: c.now, setTimeoutImpl: (f, ms) => { timers.push(ms); return { unref() {} }; }, intervalMs: 60000 }); await q2.start(); assert.equal(timers.at(-1), 60000);
});

test('recording is never delayed: enqueue is synchronous and a failing store does not lose or block events', async () => {
  let fail = true; const mem = createMemoryPulseStore(); const store = { ...mem, put: async l => { if (fail) throw new Error('db down'); return mem.put(l); } };
  const { q } = mkq({ store }); await q.start();
  assert.equal(q.enqueue(ev(1)), true, 'accepted at once'); await q.flush();
  assert.equal(q.stats().storeErr, 1); assert.equal(q.stats().unsaved, 1);
  fail = false; const r = await q.runCycle(); assert.equal(r.length, 1, 'stored at the cycle, then published'); assert.equal(mem._m.get('e1').status, 'published');
});

test('Postgres store: same behaviour through SQL (insert-or-ignore, load queued + recent published, mark published)', async () => {
  const rows = new Map(); const db = { async query(sql, p = []) {
    if (/^INSERT INTO pulse_events/.test(sql)) { if (rows.has(p[0])) return { rows: [] }; rows.set(p[0], { id: p[0], cat: p[1], cls: p[2], mag: p[3], at: p[4], status: 'queued', payload: JSON.parse(p[5]), cycle: null }); return { rows: [{ id: p[0] }] }; }
    if (/status = 'queued' ORDER/.test(sql)) return { rows: [...rows.values()].filter(x => x.status === 'queued') };
    if (/status = 'published' ORDER/.test(sql)) return { rows: [...rows.values()].filter(x => x.status === 'published').sort((a, b) => b.at - a.at).slice(0, p[0]) };
    if (/status <> 'queued'/.test(sql)) return { rows: p[0].filter(id => rows.get(id) && rows.get(id).status !== 'queued').map(id => ({ id })) };
    if (/^UPDATE pulse_events/.test(sql)) { const x = rows.get(p[0]); if (x) { x.status = p[1]; x.cycle = p[2]; if (p[3]) x.payload = JSON.parse(p[3]); } return { rows: [] }; }
    throw new Error('unexpected sql ' + sql.slice(0, 40)); } };
  const store = createPgPulseStore(db), A = mkq({ store }); await A.q.start(); for (let i = 0; i < 4; i++) A.q.enqueue(ev(i)); await A.q.flush();
  assert.equal((await A.q.runCycle()).length, 3);
  const B = mkq({ store }); await B.q.start(); assert.equal(B.q.stats().queued, 1); assert.equal(B.q.recent().length, 3);
  assert.equal(B.q.enqueue(ev(0)), false); assert.equal((await B.q.runCycle()).length, 1);
});

/* ---------- categories ---------- */
const H = '0x' + 'ab'.repeat(32), H2 = '0x' + 'ef'.repeat(32), T1 = '0x' + '1'.repeat(40), M1 = '0x' + '2'.repeat(40), T2 = '0x' + '3'.repeat(40);
function mkAct(onTrade, o = {}) { let t = NOW; const sent = [];
  class WS { constructor() { WS.i = this; this.h = {}; } on(e, f) { this.h[e] = f; } send(x) { sent.push(JSON.parse(x)); } close() {} emit(m) { this.h.message(JSON.stringify(m)); } }
  const P = createPulseActivity({ WebSocketImpl: WS, now: () => t, mainCoins: ['BTC'], stockCoins: ['xyz:TSLA'], setIntervalImpl: () => 0, setTimeoutImpl: () => 0, onTrade, fetchImpl: o.fetch || (async () => ({ ok: false, status: 500 })) });
  P.start(); WS.i.h.open(); return { P, ws: WS.i, sent, tick: ms => { t += ms; }, now: () => t }; }

test('perps, stocks and predictions reach the queue with their own category, symbol, direction and verified P&L; a $600 perp trade (below the old list floor) qualifies', async () => {
  const { q } = mkq(); await q.start();
  const fetchImpl = async u => /positions\?/.test(u) ? ({ ok: true, json: async () => [{ asset: '1234567890123', avgPrice: '0.6', size: '2000' }] }) : /trades/.test(u) ? ({ ok: true, json: async () => [{ size: 2000, price: 0.62, timestamp: 1700000000, asset: '1234567890123', side: 'BUY', transactionHash: '0x' + '9'.repeat(64), proxyWallet: M1, outcome: 'Yes', title: 'Fed cut in December?', eventSlug: 'fed-dec', name: 'mira' }] }) : ({ ok: true, json: async () => ({ mid: 0.7 }) });
  const { P, ws, tick, now, sent } = mkAct((it, view) => { const e = fromActivity(it, view); if (e) q.enqueue(e); }, { fetch: fetchImpl });
  ws.emit({ channel: 'trades', data: [{ coin: 'BTC', side: 'B', px: '60000', sz: '0.01', time: now(), hash: H, tid: 1, users: [T1, M1] }] });           /* $600 perp */
  ws.emit({ channel: 'trades', data: [{ coin: 'xyz:TSLA', side: 'A', px: '250', sz: '4', time: now(), hash: H2, tid: 2, users: [M1, T2] }] });         /* $1,000 stock */
  ws.emit({ channel: 'trades', data: [{ coin: 'BTC', side: 'B', px: '60000', sz: '0.005', time: now(), hash: '0x' + 'cd'.repeat(32), tid: 3, users: [T1, M1] }] });   /* $300: hidden */
  tick(3000); P._t.flush(); await P._t.pmPoll();
  assert.equal(P.list().filter(x => x.kind === 'perp').length, 0, 'the old list floor is unchanged');
  assert.equal(q.stats().queued, 3, 'perp $600, stock $1,000 and the $1,200 prediction; the $300 trade is not queued');
  const first0 = await q.runCycle(); assert.deepEqual(first0.map(p => p.cat), [], 'perp, stock and prediction wait for their verification');
  await P._t.enrichPm(); const first = [...first0, ...(await q.runCycle())]; assert.deepEqual(first.map(p => p.cat).sort(), ['prediction']);
  assert.equal(first.find(p => p.cat === 'prediction').payload.item.pnl.kind, 'unrealized');
  assert.equal(q.stats().queued, 2);
  const fills = [{ coin: 'xyz:TSLA', hash: H2, side: 'A', sz: '4', px: '250', startPosition: '4', dir: 'Close Long', closedPnl: '0', fee: '0', tid: 2, time: 2 }, { coin: 'BTC', hash: H, side: 'B', sz: '0.01', px: '60000', startPosition: '0', dir: 'Open Long', closedPnl: '0', fee: '0', tid: 1, time: 1 }];
  const answered = new Set();
  for (let i = 0; i < 2; i++) { const pr = P._t.enrichOne(); let done = false; pr.then(() => { done = true; });
    for (let k = 0; k < 8 && !done; k++) { await new Promise(r => setImmediate(r)); const rq = sent.filter(x => x.method === 'post').pop(); if (!rq || answered.has(rq.id)) continue; answered.add(rq.id);
      const t = rq.request.payload.type; ws.emit({ channel: 'post', data: { id: rq.id, response: { type: 'info', payload: t === 'userFills' ? { type: 'userFills', data: fills } : { type: 'clearinghouseState', data: { assetPositions: [] } } } } }); }
    await pr; }
  const second = [...(await q.runCycle()), ...(await q.runCycle())]; assert.deepEqual(second.map(p => p.cat).sort(), ['perp', 'stock']);
  const posts = [...first, ...second];
  const by = Object.fromEntries(posts.map(p => [p.cat, p.payload]));
  assert.deepEqual(Object.keys(by).sort(), ['perp', 'prediction', 'stock']);
  assert.equal(by.perp.type, 'activity'); assert.equal(by.perp.item.sym, 'BTC'); assert.equal(by.perp.item.side, 'buy'); assert.equal(by.perp.cat, 'perp'); assert.equal(by.perp.item.dir, 'Open Long', 'perp action verified from the fill'); assert.equal(by.perp.item.act, 'Open Long');
  assert.equal(by.stock.item.sym, 'TSLA'); assert.equal(by.stock.item.side, 'sell');
  assert.equal(by.prediction.item.sym, 'Yes'); assert.equal(by.prediction.item.title, 'Fed cut in December?'); assert.equal(by.prediction.item.who, M1.toLowerCase());
  assert.ok(posts.every(p => p.payload.item.who && p.payload.item.sym && p.payload.item.usd > 0), 'no blank identity, symbol or size');
});

test('a perp close with realized P&L >= $500 is a realized milestone and outranks plain trades; "since this trade" P&L never is one', async () => {
  const { q } = mkq(); await q.start();
  const { P, ws, tick, now, sent } = mkAct((it, view) => { const e = fromActivity(it, view); if (e) q.enqueue(e); });
  ws.emit({ channel: 'trades', data: [{ coin: 'BTC', side: 'A', px: '61000', sz: '1', time: now(), hash: H2, tid: 9, users: [M1, T2] }] });            /* $61,000 close */
  ws.emit({ channel: 'trades', data: [{ coin: 'BTC', side: 'B', px: '60000', sz: '0.3', time: now(), hash: H, tid: 1, users: [T1, M1] }] });            /* $18,000 trade */
  tick(3000); P._t.flush(); ws.emit({ channel: 'allMids', data: { mids: { BTC: '61000' } } });
  const pr = P._t.enrichOne(); await Promise.resolve(); let rq = sent.filter(x => x.method === 'post').pop();
  ws.emit({ channel: 'post', data: { id: rq.id, response: { type: 'info', payload: { type: 'userFills', data: [{ coin: 'BTC', hash: H2, side: 'A', sz: '1', px: '61000', startPosition: '1', dir: 'Close Long', closedPnl: '812.5', fee: '0', tid: 9, time: 9 }] } } } }); await pr;
  const [post] = await q.runCycle().then(r => r.filter(p => p.cls === 'realized')); assert.ok(post, 'realized milestone published'); assert.equal(post.payload.item.dir, 'Close Long'); assert.equal(post.payload.item.pnl.kind, 'realized'); assert.equal(post.payload.item.pnl.usd, 812.5);
  const other = [...q._Q.values()]; assert.ok(other.every(e => e.cls === 'trade'), 'the unenriched trade stays an ordinary trade (no profit invented)');
});

test('tokens: a $5 position reaching +$500 goes through the policy into the queue and out to a client in the next cycle, not immediately', async () => {
  const ref = {}; const { q } = mkq({ onPublish: posts => ref.T && ref.T.broadcastPosts(posts) }); await q.start();
  const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz', id = (s, n = 44) => (s + A.repeat(3)).replace(/[^1-9A-HJ-NP-Za-km-z]/g, '').slice(0, n), SIG = k => id('Sg' + k, 88);
  const MT = id('Qmint'), WS1 = id('Tiny'), WB = id('Big');
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 }); await new Promise(r => wss.on('listening', r)); const st = { conns: [] }; wss.on('connection', c => st.conns.push(c));
  const T = createTokLive({ WebSocketImpl: WebSocket, urls: { pumpapi: 'ws://127.0.0.1:' + wss.address().port + '/' }, upstreams: ['pumpapi'], statsMs: 3600000, record: true, pulseQueue: q });
  ref.T = T; T.start(); const cs = new WebSocketServer({ host: '127.0.0.1', port: 0 }); await new Promise(r => cs.on('listening', r)); cs.on('connection', ws => T.attach(ws, {}));
  const cl = new WebSocket('ws://127.0.0.1:' + cs.address().port); const got = [], hello = []; cl.on('message', d => { const j = JSON.parse(String(d)); if (j.type === 'hello') hello.push(j); if (j.type === 'trade' || j.type === 'milestone') got.push(j); });
  await new Promise(r => cl.on('open', r)); cl.send(JSON.stringify({ type: 'sub', mints: [], wallets: [], trades: true, pulse: true })); T._beat();
  const wait = ms => new Promise(r => setTimeout(r, ms)), until = async f => { for (let i = 0; i < 150 && !(await f()); i++) await wait(20); return f(); };
  assert.ok(await until(() => st.conns.length === 1));
  const send = o => st.conns.forEach(c => c.send(JSON.stringify(o)));
  const msg = (k, w, side, sol, tok, mc) => ({ mint: MT, action: side, txSigner: w, signature: SIG(k), quoteAmount: sol, baseAmount: tok, price: sol / tok, marketCapSol: mc, marketCapUsd: mc * 100, timestamp: Math.floor(NOW / 1000) + k, name: 'Q Coin', symbol: 'QCN' });
  send(msg(1, WS1, 'buy', 0.05, 1000, 50)); send(msg(2, WB, 'buy', 6, 1000, 60)); send(msg(2, WB, 'buy', 6, 1000, 60));
  assert.ok(await until(() => q.stats().queued >= 2)); await wait(150);
  assert.equal(got.length, 0, 'nothing is published before the cycle'); assert.equal(hello[0].pq, 1);
  const posts = await q.runCycle(); assert.ok(await until(() => got.length === posts.length));
  const kinds = got.map(x => x.type + ':' + (x.ms || x.side) + ':' + x.cat); assert.ok(kinds.includes('trade:buy:token')); assert.ok(kinds.includes('milestone:unrealized:token'), JSON.stringify(kinds));
  assert.ok(got.every(x => x.cat === 'token' && x.symbol === 'QCN'));
  assert.ok(got.find(x => x.type === 'milestone' && x.w === WS1) , 'the $5 wallet appears');
  cl.close(); T.stop(); cs.close(); await new Promise(r => { st.conns.forEach(c => c.terminate()); wss.close(r); });
});

test('an unverified perp expires after unverifiedMs and is never published without its action', async () => {
  const { q, c } = mkq({ unverifiedMs: 600000 }); await q.start();
  q.enqueue({ id: 'pa_x', cat: 'perp', cls: 'trade', mag: 900, at: c.now(), payload: { type: 'activity', item: { id: 'x', kind: 'perp', sym: 'BTC', dir: null, act: null } } });
  assert.equal((await q.runCycle()).length, 0); assert.equal(q.stats().queued, 1);
  c.tick(700000); assert.equal((await q.runCycle()).length, 0); assert.equal(q.stats().queued, 0); assert.equal(q.stats().expired, 1);
});
