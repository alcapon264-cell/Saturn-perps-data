import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer, WebSocket } from 'ws';
import { createTokLive } from '../src/tok-live.js';
import { createDisc } from '../src/disc.js';

const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const id = (s, n = 44) => (s + A.repeat(3)).replace(/[^1-9A-HJ-NP-Za-km-z]/g, '').slice(0, n);
const SIG = k => id('Sig' + k, 88);
const wait = ms => new Promise(r => setTimeout(r, ms));
const until = async (f, ms = 3000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await f()) return true; await wait(20); } return false; };
async function upstream() {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 }); await new Promise(r => wss.on('listening', r));
  const st = { conns: [] }; wss.on('connection', c => st.conns.push(c));
  st.url = 'ws://127.0.0.1:' + wss.address().port + '/';
  st.send = o => st.conns.filter(c => c.readyState === 1).forEach(c => c.send(JSON.stringify(o)));
  st.close = () => new Promise(r => { st.conns.forEach(c => c.terminate()); wss.close(r); });
  return st;
}

test('r704 always-on stream; Soon = on the curve near the end, highest first; Graduated = crossed the end of the curve', async () => {
  const pa = await upstream();
  const T = createTokLive({ WebSocketImpl: WebSocket, urls: { pumpapi: pa.url }, upstreams: ['pumpapi'], statsMs: 3600000, record: true, alwaysOn: true });
  T.start(); assert.ok(await until(() => pa.conns.length === 1), 'connects with nobody watching');
  const pm = s => id(s, 40) + 'pump', NEAR = pm('Nearx'), MID = pm('Midxx'), LOW = pm('Lowxx'), GR = pm('Gradx'), OTHER = id('Othrx');
  const buy = (m, mcs, k) => pa.send({ mint: m, action: 'buy', txSigner: id('W' + k), signature: SIG(m.slice(0, 4) + k), quoteAmount: 1, marketCapSol: mcs, marketCapUsd: mcs * 150, priceUsd: mcs * 1.5e-7, timestamp: 1 });
  for (let i = 0; i < 4; i++) { buy(NEAR, 330 + i, 'a' + i); buy(MID, 150 + i, 'b' + i); buy(LOW, 40 + i, 'c' + i); }
  buy(OTHER, 330, 'e0'); buy(OTHER, 331, 'e1'); buy(OTHER, 332, 'e2'); buy(GR, 300, 'd0'); buy(GR, 360, 'd1'); buy(GR, 412, 'd2');
  assert.ok(await until(() => T.feed('soon').length === 2 && T.feed('grad').length === 1));
  const s = T.feed('soon'); assert.deepEqual(s.map(x => x.mint), [NEAR, MID]); assert.ok(s[0].curve > 85 && s[0].curve < 100, 'curve % ' + s[0].curve); assert.ok(s[1].curve > 60 && s[1].curve < s[0].curve);
  assert.equal(T.feed('grad')[0].mint, GR); assert.ok(!s.some(x => x.mint === OTHER), 'other launchpads are not in Soon'); assert.ok(!T.feed('soon').some(x => x.mint === GR));
  T.stop(); await pa.close();
});

test('r704 disc: PumpSwap pools from GeckoTerminal new pools count as graduated; most holders sorted from trending + hot', async () => {
  const P = id('Pswap'), Q = id('Pfunx'), H1 = id('Holda'), H2 = id('Holdb');
  const pool = (m, d, at) => ({ attributes: { name: 'X / SOL', pool_created_at: at, fdv_usd: '90000', base_token_price_usd: '0.00009' }, relationships: { base_token: { data: { id: 'solana_' + m } }, dex: { data: { id: d } } } });
  const fetchImpl = async u => ({ ok: true, json: async () => {
    if (u.includes('/new_pools')) return { data: u.endsWith('page=1') ? [pool(P, 'pumpswap', new Date().toISOString()), pool(Q, 'pump-fun', new Date().toISOString())] : [] };
    if (u.includes('/trending_pools')) return { data: u.endsWith('page=1') ? [pool(H1, 'raydium'), pool(H2, 'raydium')] : [] };
    const m = u.split('/tokens/')[1].split('/')[0]; return { data: { attributes: { name: m.slice(0, 4), symbol: 'S', holders: { count: m === H2 ? 5000 : m === H1 ? 900 : 10 } } } };
  } });
  const D = createDisc({ fetchImpl, setIntervalImpl: () => null });
  await D.run();
  assert.deepEqual(D.grad([]).map(x => x.mint), [P]);
  assert.deepEqual(D.holders().slice(0, 2).map(x => [x.mint, x.holders]), [[H2, 5000], [H1, 900]]);
});
