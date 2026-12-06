import test from 'node:test'; import assert from 'node:assert/strict';
import { createTokPnl } from '../src/tok-pnl.js';
const W = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU', M = 'So11111111111111111111111111111111111111112', ATA = '4Nd1mYQzvgnVGLjtRzTmbmDrXkYkJdEaZtVUpBpTQaU3';
const tb = (amt) => [{ mint: M, owner: W, uiTokenAmount: { amount: String(amt) } }];
const tx = (pre, post, preSol, postSol, fee = 5000) => ({ meta: { err: null, fee, preBalances: [preSol], postBalances: [postSol], preTokenBalances: tb(pre), postTokenBalances: tb(post) }, transaction: { message: { accountKeys: [W] } } });
const mk = txs => ({ raw: async () => ({ value: [{ pubkey: ATA, account: { data: { parsed: { info: { tokenAmount: { amount: '600' } } } } } }] }),
  signatures: async () => txs.map((_, i) => ({ signature: 's' + i, err: null, blockTime: 100 - i })), tx: async s => txs[Number(s.slice(1))] });
test('buy then partial sell gives cost and proceeds in SOL', async () => {
  const p = createTokPnl({ rpc: mk([tx(1000, 600, 3e9, 3.5e9 - 5000), tx(0, 1000, 5e9, 3e9 - 5000)]) });
  const r = await p.compute(M, [W]); const x = r.wallets[0];
  assert.equal(x.buys, 1); assert.equal(x.sells, 1); assert.ok(Math.abs(x.buySol - 2) < 1e-6); assert.ok(Math.abs(x.sellSol - 0.5) < 1e-6); assert.equal(x.exact, true); assert.equal(x.bal, '600');
});
test('transfer without SOL move makes it not exact; bad wallet ignored', async () => {
  const p = createTokPnl({ rpc: mk([tx(0, 50, 1e9, 1e9 - 5000)]) });
  const r = await p.compute(M, [W, 'nope']); assert.equal(r.wallets.length, 1); assert.equal(r.wallets[0].xfer, 1); assert.equal(r.wallets[0].exact, false);
  assert.equal((await p.compute('bad', [W])).error, 'bad_mint');
});
test('request() answers at once with pending, then ready after the background work finishes', async () => {
  const p = createTokPnl({ rpc: mk([tx(0, 1000, 5e9, 3e9 - 5000)]) });
  const a = p.request(M, [W]); assert.deepEqual(a.wallets, []); assert.deepEqual(a.pending, [W]);
  await new Promise(r => setTimeout(r, 30));
  const b = p.request(M, [W]); assert.equal(b.wallets.length, 1); assert.deepEqual(b.pending, []); assert.equal(b.wallets[0].buys, 1);
});
