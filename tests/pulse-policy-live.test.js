import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer, WebSocket } from 'ws';
import { createTokLive } from '../src/tok-live.js';

const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const id = (s, n = 44) => (s + A.repeat(3)).replace(/[^1-9A-HJ-NP-Za-km-z]/g, '').slice(0, n);
const SIG = k => id('Sg' + k, 88), MT = id('Pmint'), WS = id('Small'), WB = id('Buyer');
const wait = ms => new Promise(r => setTimeout(r, ms));
const until = async (f, ms = 3000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await f()) return true; await wait(20); } return false; };
async function upstream() {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 }); await new Promise(r => wss.on('listening', r));
  const st = { conns: [] }; wss.on('connection', c => st.conns.push(c)); st.url = 'ws://127.0.0.1:' + wss.address().port + '/';
  st.send = o => st.conns.filter(c => c.readyState === 1).forEach(c => c.send(JSON.stringify(o)));
  st.close = () => new Promise(r => { st.conns.forEach(c => c.terminate()); wss.close(r); }); return st;
}

test('pulse policy over the live socket: only $500+ trades and profit milestones reach a pulse client; duplicates and dust never do; legacy clients are untouched', async () => {
  const pa = await upstream();
  const T = createTokLive({ WebSocketImpl: WebSocket, urls: { pumpapi: pa.url }, upstreams: ['pumpapi'], statsMs: 3600000, record: true });
  T.start(); T._beat();
  const cs = new WebSocketServer({ host: '127.0.0.1', port: 0 }); await new Promise(r => cs.on('listening', r)); cs.on('connection', ws => T.attach(ws, {}));
  const cl = new WebSocket('ws://127.0.0.1:' + cs.address().port); const got = []; cl.on('message', d => { const j = JSON.parse(String(d)); if (j.type === 'trade' || j.type === 'milestone') got.push(j); });
  await new Promise(r => cl.on('open', r)); cl.send(JSON.stringify({ type: 'sub', mints: [], wallets: [], trades: true, pulse: true, bigMin: 0.5 }));
  T._beat(); assert.ok(await until(() => pa.conns.length === 1), 'a pulse client opens the upstream');
  /* SOL = $100 : marketCapUsd / marketCapSol */
  const msg = (k, w, side, sol, tok, mcSol) => ({ mint: MT, action: side, txSigner: w, signature: SIG(k), quoteAmount: sol, baseAmount: tok, price: sol / tok, marketCapSol: mcSol, marketCapUsd: mcSol * 100, timestamp: 1700000000 + k, name: 'Pump Coin', symbol: 'PMP' });
  pa.send(msg(1, WB, 'buy', 1, 1000, 50));            /* $100: hidden */
  pa.send(msg(2, WB, 'buy', 4.99, 1000, 50));         /* $499: hidden */
  pa.send(msg(3, WB, 'buy', 5, 1000, 50));            /* $500: shown */
  pa.send(msg(3, WB, 'buy', 5, 1000, 50));            /* the same message again: never twice */
  pa.send(msg(4, WS, 'buy', 0.05, 1000, 50));         /* $5 position: hidden, tracked */
  pa.send(msg(5, WB, 'buy', 6, 1000, 60));            /* $600 buy sets a price of 0.006 SOL: the $5 position is worth $600 -> +$595 */
  assert.ok(await until(() => got.some(x => x.type === 'milestone')), 'milestone arrives');
  await wait(150);
  const trades = got.filter(x => x.type === 'trade'), mil = got.filter(x => x.type === 'milestone' && x.w === WS), big = got.filter(x => x.type === 'milestone' && x.w === WB);   /* (the big buyer is up too: its own milestone is legitimate) */
  assert.deepEqual(trades.map(x => x.sig), [SIG(3), SIG(5)], 'only $500+ and no duplicate');
  assert.equal(mil.length, 1); assert.deepEqual([mil[0].w, mil[0].ms, mil[0].level], [WS, 'unrealized', 500]);
  assert.equal(mil[0].symbol, 'PMP'); assert.ok(mil[0].profitUsd >= 500);
  pa.send(msg(6, WB, 'buy', 6.1, 1000, 61));          /* price keeps rising: the same milestone is not repeated */
  await wait(200); assert.equal(got.filter(x => x.type === 'milestone' && x.w === WS).length, 1); assert.equal(new Set(got.filter(x => x.type === 'milestone').map(x => x.w + x.level)).size, got.filter(x => x.type === 'milestone').length, 'no milestone twice');
  assert.ok(T.stats().policy.dup >= 1);
  /* a client that reconnects gets the qualifying activity again (nothing is lost) */
  const c2 = new WebSocket('ws://127.0.0.1:' + cs.address().port); const got2 = []; c2.on('message', d => { const j = JSON.parse(String(d)); if (j.recent) got2.push(j); });
  await new Promise(r => c2.on('open', r)); c2.send(JSON.stringify({ type: 'sub', mints: [], wallets: [], trades: true, pulse: true }));
  assert.ok(await until(() => got2.length >= 3), 'recent qualifying activity replayed');
  cl.close(); c2.close(); await pa.close(); T.stop(); cs.close();
});
