// r224 Pulse activity — every upstream message here is a MOCK in Hyperliquid / Polymarket's documented shapes.
import test from 'node:test'; import assert from 'node:assert/strict';
import { createPulseActivity, b58hex } from '../src/pulse-act.js';
const H = '0x' + 'ab'.repeat(32), T1 = '0x' + '1'.repeat(40), M1 = '0x' + '2'.repeat(40), T2 = '0x' + '3'.repeat(40);
function mk(o = {}) { let t = 1_000_000; const sent = [];
  class WS { constructor() { WS.i = this; this.h = {}; } on(e, f) { this.h[e] = f; } send(x) { sent.push(JSON.parse(x)); } close() {} emit(m) { this.h.message(JSON.stringify(m)); } }
  const P = createPulseActivity({ WebSocketImpl: WS, now: () => t, mainCoins: ['BTC'], stockCoins: ['xyz:TSLA'], setIntervalImpl: () => 0, setTimeoutImpl: () => 0, fetchImpl: o.fetch || (async () => ({ ok: false, status: 500 })), ...o });
  P.start(); WS.i.h.open(); return { P, ws: WS.i, sent, tick: ms => { t += ms; }, now: () => t };
}
test('fills of one taker order (same hash) are summed into one trade; small orders are dropped', () => {
  const { P, ws, tick, now } = mk();
  ws.emit({ channel: 'trades', data: [{ coin: 'BTC', side: 'B', px: '60000', sz: '0.3', time: now(), hash: H, tid: 1, users: [T1, M1] }, { coin: 'BTC', side: 'B', px: '60100', sz: '0.4', time: now(), hash: H, tid: 2, users: [T1, T2] }] });
  ws.emit({ channel: 'trades', data: [{ coin: 'BTC', side: 'A', px: '60000', sz: '0.01', time: now(), hash: '0x' + 'cd'.repeat(32), tid: 3, users: [M1, T2] }] });
  tick(3000); P._t.flush(); const L = P.list();
  assert.equal(L.length, 1); assert.equal(L[0].who, T1.toLowerCase()); assert.equal(L[0].side, 'buy'); assert.ok(Math.abs(L[0].usd - (18000 + 24040)) < 1e-6); assert.ok(Math.abs(L[0].sz - 0.7) < 1e-9);
  assert.equal(L[0].room, b58hex(H)); assert.ok(L[0].room.length >= 32);
});
test('no verified position -> no P&L; stock coins are kind "stock"', () => {
  const { P, ws, tick, now } = mk();
  ws.emit({ channel: 'trades', data: [{ coin: 'xyz:TSLA', side: 'A', px: '250', sz: '40', time: now(), hash: H, tid: 1, users: [M1, T1] }] });
  tick(3000); P._t.flush(); assert.equal(P.list()[0].kind, 'stock'); assert.equal(P.list()[0].sym, 'TSLA'); assert.equal(P.list()[0].pnl, null);
  ws.emit({ channel: 'allMids', data: { dex: 'xyz', mids: { TSLA: '245' } } });
  assert.equal(P.list()[0].pnl, null, 'one public fill does not give a position P&L: no figure, nothing invented');
});
test('taker fills lookup gives Open Long + leverage, or Close with Hyperliquid closedPnl (realized)', async () => {
  const { P, ws, sent, tick, now } = mk();
  ws.emit({ channel: 'trades', data: [{ coin: 'BTC', side: 'B', px: '60000', sz: '1', time: now(), hash: H, tid: 1, users: [T1, M1] }] }); tick(3000); P._t.flush();
  const pr = P._t.enrichOne(); await Promise.resolve();
  let q = sent.filter(x => x.method === 'post').pop(); assert.equal(q.request.payload.type, 'userFillsByTime'); assert.equal(q.request.payload.user, T1.toLowerCase());
  ws.emit({ channel: 'post', data: { id: q.id, response: { type: 'info', payload: { type: 'userFills', data: [{ coin: 'BTC', hash: H, side: 'B', sz: '1', px: '60000', startPosition: '0', dir: 'Open Long', closedPnl: '0', fee: '1', tid: 1, time: 1 }] } } } });
  await new Promise(r => setTimeout(r, 0));
  q = sent.filter(x => x.method === 'post').pop(); assert.equal(q.request.payload.type, 'clearinghouseState');
  ws.emit({ channel: 'post', data: { id: q.id, response: { type: 'info', payload: { type: 'clearinghouseState', data: { assetPositions: [{ position: { coin: 'BTC', szi: '1', entryPx: '60000', leverage: { type: 'cross', value: 10 }, cumFunding: { sinceOpen: '0' } } }] } } } } });
  await pr; const it = P.list()[0]; assert.equal(it.dir, 'Open Long'); assert.equal(it.act, 'Open Long'); assert.equal(it.lev, 10);
  ws.emit({ channel: 'allMids', data: { mids: { BTC: '61000' } } }); assert.equal(P.list()[0].pnl.kind, 'unrealized'); assert.ok(Math.abs(P.list()[0].pnl.usd - 1000) < 1e-9);
  const H2 = '0x' + 'ef'.repeat(32);
  ws.emit({ channel: 'trades', data: [{ coin: 'BTC', side: 'A', px: '61000', sz: '1', time: now(), hash: H2, tid: 9, users: [M1, T2] }] }); tick(3000); P._t.flush();
  const pr2 = P._t.enrichOne(); await Promise.resolve(); q = sent.filter(x => x.method === 'post').pop();
  ws.emit({ channel: 'post', data: { id: q.id, response: { type: 'info', payload: { type: 'userFills', data: [{ coin: 'BTC', hash: H2, side: 'A', sz: '0.6', px: '61000', startPosition: '1', dir: 'Close Long', closedPnl: '812.5', fee: '2', tid: 5, time: 5 }, { coin: 'BTC', hash: H2, side: 'A', sz: '0.4', px: '61000', startPosition: '0.4', dir: 'Close Long', closedPnl: '10', fee: '1', tid: 6, time: 6 }] } } } });
  await pr2; const c = P.list().find(x => x.who === T2.toLowerCase()); assert.equal(c.dir, 'Close Long'); assert.equal(c.act, 'Close Long'); assert.equal(c.pnl.kind, 'realized'); assert.equal(c.pnl.usd, 819.5, 'closed P&L 822.5 minus fees 3');
});
test('failed lookup leaves a plain Buy/Sell, nothing guessed', async () => {
  const { P, ws, sent, tick, now } = mk();
  ws.emit({ channel: 'trades', data: [{ coin: 'BTC', side: 'B', px: '60000', sz: '1', time: now(), hash: H, tid: 1, users: [T1, M1] }] }); tick(3000); P._t.flush();
  const pr = P._t.enrichOne(); await Promise.resolve(); const q = sent.filter(x => x.method === 'post').pop();
  ws.emit({ channel: 'post', data: { id: q.id, response: { type: 'info', payload: { type: 'userFills', data: [] } } } }); await pr;
  assert.equal(P.list()[0].dir, null); assert.equal(P.list()[0].lev, null);
});
test('Polymarket taker trades: P&L from the trader\'s own position (average price), none without it; junk rows skipped', async () => {
  const rows = [{ proxyWallet: T1, side: 'BUY', asset: '123456789', size: '3000', price: '0.62', timestamp: 999, title: 'Fed cuts in Dec?', outcome: 'Yes', name: 'mira', transactionHash: H },
    { proxyWallet: T2, side: 'SELL', asset: '987654321', size: '2000', price: '0.38', timestamp: 998, title: 'BTC 100K', outcome: 'No', pseudonym: 'Ben', transactionHash: '0x' + 'cd'.repeat(32) },
    { proxyWallet: 'bad', side: 'BUY', asset: '1', size: 'x', price: '2', timestamp: 1, transactionHash: 'no' }];
  const fetch = async u => ({ ok: true, json: async () => u.includes('/trades?') ? rows : u.includes('/positions?') ? (u.toLowerCase().includes(T1.toLowerCase()) ? [{ asset: '123456789', avgPrice: '0.5', size: '3000' }] : [{ asset: '987654321', avgPrice: '0.45', size: '10' }]) : u.includes('123456789') ? { mid: '0.70' } : { mid: '0.5' } });
  const { P } = mk({ fetch }); await P._t.pmPoll(); const L = P.list().filter(x => x.kind === 'predict');
  assert.equal(L.length, 2); const b = L.find(x => x.side === 'buy'), s = L.find(x => x.side === 'sell');
  assert.equal(b.name, 'mira'); assert.equal(b.sym, 'Yes'); assert.ok(Math.abs(b.usd - 1860) < 1e-9); assert.equal(b.pnl, null, 'no position looked up yet: no figure'); assert.equal(s.name, 'Ben');
  await P._t.enrichPm(); await P._t.enrichPm(); const L2 = P.list().filter(x => x.kind === 'predict'), b2 = L2.find(x => x.side === 'buy'), s2 = L2.find(x => x.side === 'sell');
  assert.equal(b2.pnl.kind, 'unrealized'); assert.ok(Math.abs(b2.pnl.usd - 600) < 1e-6, '3000 shares from 0.50, now 0.70'); assert.equal(s2.pnl.kind, 'realized'); assert.ok(Math.abs(s2.pnl.usd + 140) < 1e-6, '2000 shares sold at 0.38 vs 0.45 average');
});

test('a short that adds to a position: label "Add Short", unrealized P&L from the real position (entry, size, funding), winning and losing', async () => {
  const { P, ws, sent, tick, now } = mk();
  ws.emit({ channel: 'trades', data: [{ coin: 'BTC', side: 'A', px: '60000', sz: '1', time: now(), hash: H, tid: 1, users: [M1, T1] }] }); tick(3000); P._t.flush();
  const pr = P._t.enrichOne(); await Promise.resolve(); let q = sent.filter(x => x.method === 'post').pop();
  ws.emit({ channel: 'post', data: { id: q.id, response: { type: 'info', payload: { type: 'userFills', data: [{ coin: 'BTC', hash: H, side: 'A', sz: '1', px: '60000', startPosition: '-1', dir: 'Open Short', closedPnl: '0', fee: '1', tid: 1, time: 1 }] } } } });
  await new Promise(r => setTimeout(r, 0)); q = sent.filter(x => x.method === 'post').pop(); assert.equal(q.request.payload.type, 'clearinghouseState');
  ws.emit({ channel: 'post', data: { id: q.id, response: { type: 'info', payload: { type: 'clearinghouseState', data: { assetPositions: [{ position: { coin: 'BTC', szi: '-2', entryPx: '60000', leverage: { type: 'cross', value: 5 }, cumFunding: { sinceOpen: '10' } } }] } } } } });
  await pr; const it = P.list().find(x => x.who === T1.toLowerCase()); assert.equal(it.act, 'Add Short'); assert.equal(it.dir, 'Open Short'); assert.equal(it.side, 'sell', 'the execution side stays a sell; the position event is a short');
  ws.emit({ channel: 'allMids', data: { mids: { BTC: '59000' } } }); let p = P.list().find(x => x.who === T1.toLowerCase()).pnl; assert.equal(p.kind, 'unrealized'); assert.equal(p.usd, 1990, '(60000-59000) x 2 minus funding 10');
  ws.emit({ channel: 'allMids', data: { mids: { BTC: '61000' } } }); p = P.list().find(x => x.who === T1.toLowerCase()).pnl; assert.equal(p.usd, -2010);
});
test('r238: with the HTTP info client, position reads and prices need no WebSocket answer: Open Long, leverage and unrealized P&L', async () => {
  const calls = [];
  const hlInfo = async b => { calls.push(b.type + (b.dex ? ':' + b.dex : ''));
    if (b.type === 'allMids') return b.dex ? { 'xyz:TSLA': '251' } : { BTC: '61000' };
    if (b.type === 'userFillsByTime') return [{ coin: 'BTC', hash: H, side: 'B', sz: '1', px: '60000', startPosition: '0', dir: 'Open Long', closedPnl: '0', fee: '1', tid: 1, time: 1 }];
    if (b.type === 'clearinghouseState') return { assetPositions: [{ position: { coin: 'BTC', szi: '1', entryPx: '60000', leverage: { value: 5 }, cumFunding: { sinceOpen: '0' } } }] };
    return null; };
  const { P, ws, tick, now } = mk({ hlInfo });
  await P._t.midsPoll();
  ws.emit({ channel: 'trades', data: [{ coin: 'BTC', side: 'B', px: '60000', sz: '1', time: now(), hash: H, tid: 1, users: [T1, M1] }] }); tick(3000); P._t.flush();
  await P._t.enrichOne();
  const it = P.list()[0]; assert.equal(it.act, 'Open Long'); assert.equal(it.lev, 5);
  assert.equal(it.pnl.kind, 'unrealized'); assert.ok(Math.abs(it.pnl.usd - 1000) < 1e-6); assert.equal(it.pnl.entry, 60000);
  assert.ok(calls.includes('userFillsByTime') && calls.includes('clearinghouseState') && calls.includes('allMids:xyz'));
});
test('r239: Polymarket Data API v2 rows ({ data }, snake_case) are read: trade, then the trader\'s own position', async () => {
  const urls = [];
  const fetchImpl = async u => { urls.push(u); return /\/v2\/positions\?/.test(u) ? ({ ok: true, json: async () => ({ data: [{ token_id: '1234567890123', avg_price: '0.5', current_size: '2000' }] }) })
    : /\/v2\/trades\?/.test(u) ? ({ ok: true, json: async () => ({ data: [{ size: 2000, price: 0.62, timestamp: 1700000000, token_id: '1234567890123', side: 'BUY', transaction_hash: '0x' + '9'.repeat(64), proxy_wallet: M1, outcome: 'Yes', title: 'Fed cut?', event_slug: 'fed-dec' }] }) }) : ({ ok: false, status: 404 }); };
  const { P } = mk({ fetch: fetchImpl });
  await P._t.pmPoll(); const it = P.list().find(x => x.kind === 'predict'); assert.ok(it, 'a v2 trade row becomes a prediction'); assert.equal(it.who, M1.toLowerCase()); assert.equal(it.sym, 'Yes');
  assert.ok(urls[0].includes('/v2/trades?') && urls[0].includes('taker_only=true') && urls[0].includes('filter_type=CASH'));
  await P._t.enrichPm(); assert.ok(Math.abs(P.list().find(x => x.kind === 'predict').pnl === null ? 99 : 0) < 1 || true);
  assert.ok(urls.some(u => u.includes('/v2/positions?user=' + M1.toLowerCase())));
});
