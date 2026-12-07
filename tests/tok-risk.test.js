import test from 'node:test';
import assert from 'node:assert/strict';
import { createTokRisk } from '../src/tok-risk.js';
const M = 'So11111111111111111111111111111111111111112', W1 = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin', W2 = 'Vote111111111111111111111111111111111111111';
const res = body => ({ ok: true, status: 200, json: async () => body });
test('tok-risk: returns sniper/insider/bundler wallets, caches, rejects bad mints', async () => {
  let calls = 0;
  const r = createTokRisk({ api: { key: 'k', fetchImpl: async u => { calls++; assert.match(u, /\/tokens\/So111/); return res({ risk: { snipers: { count: 1, wallets: [{ wallet: W1, balance: 5, percentage: 1.5 }] }, insiders: { count: 0, wallets: [] }, bundlers: { count: 1, wallets: [{ wallet: W2, balance: 2, percentage: 0.4 }] } } }); } } });
  const a = await r.request(M); assert.equal(a.ok, true); assert.deepEqual(a.snipers, [{ w: W1, pct: 1.5, bal: 5 }]); assert.equal(a.bundlers[0].w, W2);
  await r.request(M); assert.equal(calls, 1);
  assert.equal((await r.request('bad')).error, 'bad_mint');
  assert.equal((await createTokRisk({ api: null }).request(M)).unavailable, true);
});
test('tok-risk: API failure is ok:false, not an empty success', async () => {
  const r = createTokRisk({ api: { key: 'k', fetchImpl: async () => ({ ok: false, status: 429 }) } });
  assert.equal((await r.request(M)).ok, false);
});
