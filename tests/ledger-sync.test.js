// r225 backfill tests: a fake provider serves a scripted history in the real getSignaturesForAddress / getTransaction shapes.
import test from 'node:test'; import assert from 'node:assert/strict';
import { createLedgerSync, createMemoryStore, createPgStore } from '../src/ledger-sync.js';
import { buildPositions } from '../src/ledger.js';
const W = 'WaLLetAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1', M = 'MintAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1', L = 1e9, RENT = 2039280;
const sigName = i => '5' + 'A'.repeat(69) + 'abcdefghij'[i];   /* base58-valid fake signatures */
/* history index 0 = oldest. buys at i=0,1 (1 SOL for 100 tokens each), sell at i=2 (3 SOL for 150), failed tx at i=3, a transfer-in at i=4 */
function mkTx(i) {
  const base = { blockTime: 1000 + i, transaction: { message: { accountKeys: [W, 'ata', 'pool'] } } }, tb = (o, raw) => ({ accountIndex: 1, owner: o, mint: M, uiTokenAmount: { amount: String(raw), decimals: 6 } });
  if (i < 2) return { ...base, meta: { err: null, fee: 5000, preBalances: [10 * L, 0, 0], postBalances: [10 * L - L - (i === 0 ? RENT : 0) - 5000, i === 0 ? RENT : 0, L], preTokenBalances: i ? [tb(W, 100e6)] : [], postTokenBalances: [tb(W, 100e6 * (i + 1))] } };
  if (i === 2) return { ...base, meta: { err: null, fee: 5000, preBalances: [5 * L, RENT, 9 * L], postBalances: [5 * L + 3 * L - 5000, RENT, 6 * L], preTokenBalances: [tb(W, 200e6)], postTokenBalances: [tb(W, 50e6)] } };
  if (i === 3) return { ...base, meta: { err: { InstructionError: [0, 'x'] }, fee: 5000, preBalances: [5 * L, 0, 0], postBalances: [5 * L - 5000, 0, 0], preTokenBalances: [], postTokenBalances: [] } };
  return { ...base, transaction: { message: { accountKeys: ['other', 'ataO', W, 'ata'] } }, meta: { err: null, fee: 5000, preBalances: [5 * L, 0, 1 * L, 0], postBalances: [5 * L - 5000, 0, 1 * L, 0], preTokenBalances: [{ accountIndex: 1, owner: 'other', mint: M, uiTokenAmount: { amount: '9000000', decimals: 6 } }], postTokenBalances: [{ accountIndex: 3, owner: W, mint: M, uiTokenAmount: { amount: '7000000', decimals: 6 } }, { accountIndex: 1, owner: 'other', mint: M, uiTokenAmount: { amount: '2000000', decimals: 6 } }] } };
}
function provider(n, o = {}) {
  const calls = { sigs: 0, tx: 0, txBySig: {} }, failOnce = new Set(o.failOnce || []); let N = n;
  const rpc = { signatures: async (w, { before, limit }) => { calls.sigs++; if (o.sigDie && calls.sigs === o.sigDie) throw new Error('rpc down'); const all = Array.from({ length: N }, (_, i) => N - 1 - i);   /* newest first */
      const start = before ? all.findIndex(i => sigName(i) === before) + 1 : 0; return all.slice(start, start + limit).map(i => ({ signature: sigName(i), err: i === 3 ? { x: 1 } : null })); },
    tx: async sig => { calls.tx++; calls.txBySig[sig] = (calls.txBySig[sig] || 0) + 1; if (failOnce.has(sig)) { failOnce.delete(sig); throw new Error('429'); } return mkTx(sigIndex(sig)); } };
  return { rpc, calls, grow: k => { N += k; } };
}
const sigIndex = s => 'abcdefghij'.indexOf(s[s.length - 1]);
test('full backfill paginates to the end, ignores the failed tx, classifies buy/buy/sell/receive and rebuilds FIFO correctly', async () => {
  const st = createMemoryStore(), p = provider(5), sync = createLedgerSync({ store: st, rpc: p.rpc, pageSize: 2, maxTxPerRun: 100 });
  const r = await sync.run(W); assert.equal(r.status, 'complete'); assert.equal(r.done, true); assert.equal(st._ev.size, 4, '2 buys + sell + receive, failed tx ignored');
  const P = buildPositions(await st.events(W))[0];
  /* buy1 100@1, buy2 100@1, sell 150 for 3 (cost 1+0.5=1.5 -> +1.5), receive 7 unknown cost => remaining 50+7=57 */
  assert.ok(Math.abs(P.realized - 1.5) < 1e-6, 'realized ' + P.realized); assert.equal(P.remainingQty, 57); assert.equal(P.incomplete, true); assert.equal(P.status, 'open');
});
test('21 interrupted backfill resumes from the checkpoint; nothing is fetched twice or lost; no arbitrary cap', async () => {
  const st = createMemoryStore(), p = provider(5, { sigDie: 3 }), sync = createLedgerSync({ store: st, rpc: p.rpc, pageSize: 2, maxTxPerRun: 100 });
  const a = await sync.run(W); assert.equal(a.status, 'error'); const mid = await st.getState(W); assert.equal(mid.done, false); assert.ok(mid.before);
  const seen = { ...p.calls.txBySig }; const b = await sync.run(W); assert.equal(b.status, 'complete'); assert.equal(st._ev.size, 4);
  for (const [s, n] of Object.entries(p.calls.txBySig)) assert.ok(n <= (seen[s] ? 1 : 1), 'each transaction downloaded once: ' + s);
  const c = await sync.run(W); assert.equal(c.status, 'complete'); assert.equal(p.calls.tx, 5 - 1 + 0, 'a finished wallet is not re-downloaded (4 real txs fetched once in total)');
});
test('per-run budget gives status "partial" and the next runs finish the whole history (no silent truncation)', async () => {
  const st = createMemoryStore(), p = provider(5), sync = createLedgerSync({ store: st, rpc: p.rpc, pageSize: 1, maxTxPerRun: 2 });
  assert.equal((await sync.run(W)).status, 'partial'); let r; for (let i = 0; i < 6; i++) { r = await sync.run(W); if (r.done) break; } assert.equal(r.status, 'complete'); assert.equal(st._ev.size, 4);
});
test('new activity after a completed backfill is picked up incrementally and duplicates are impossible', async () => {
  const st = createMemoryStore(), p = provider(3), sync = createLedgerSync({ store: st, rpc: p.rpc, pageSize: 10 });
  await sync.run(W); const n0 = p.calls.tx; p.grow(2); await sync.run(W);   /* indices 3 (failed) and 4 (receive) are new */
  assert.equal(st._ev.size, 3 + 1 - 0, '3 old events + the new receive'); assert.equal(p.calls.tx - n0, 1, 'only the new signature fetched'); await sync.run(W); assert.equal(st._ev.size, 4);
});
test('a provider error on one transaction is retried on the next run, not dropped', async () => {
  const st = createMemoryStore(), p = provider(3, { failOnce: [sigName(1)] }), sync = createLedgerSync({ store: st, rpc: p.rpc, pageSize: 10 });
  const a = await sync.run(W); assert.equal(a.pendingRetries, 1); assert.equal(st._ev.size, 2); const b = await sync.run(W); assert.equal(b.pendingRetries, 0); assert.equal(st._ev.size, 3); assert.equal(b.status, 'complete');
});
test('bad wallet is rejected; concurrent runs on one wallet are not duplicated', async () => {
  const st = createMemoryStore(), p = provider(3), sync = createLedgerSync({ store: st, rpc: p.rpc }); await assert.rejects(() => sync.run('nope'), /bad_wallet/);
  const [a, b] = await Promise.all([sync.run(W), sync.run(W)]); assert.ok(a.skipped || b.skipped); assert.equal(st._ev.size, 3);
});
test('Postgres store issues idempotent SQL (ON CONFLICT DO NOTHING) against the migration\'s tables — MOCKED db, not run against real Postgres', async () => {
  const sql = []; const db = { query: async (q, a) => { sql.push(q); return { rows: [], rowCount: 1 }; } }; const s = createPgStore(db);
  await s.putEvents([{ id: 'x', chain: 'sol', wallet: W, asset: M, kind: 'buy', qty: 1, sol: 1, sig: 's' }]); await s.saveState(W, { done: true }); await s.getState(W); await s.events(W);
  assert.ok(sql[0].includes('ON CONFLICT (id) DO NOTHING') && sql[1].includes('ON CONFLICT (wallet) DO UPDATE') && sql[2].includes('FROM ledger_sync') && sql[3].includes('FROM ledger_events'));
});
