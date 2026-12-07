// MOCKED provider (no live blockchain): wallets stored in track-from-start mode recover their older history through a SEPARATE cursor (s.hist); the original checkpoint is never rewritten.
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

const snap = s => ({ newest: s.newest, before: s.before, done: s.done, mode: s.mode, startedAt: s.startedAt, status: s.status });
async function fromStartWallet(n0, n1) {   /* first seen with n0 txs (starting line = newest), then n1-n0 newer txs are tracked */
  const store = createMemoryStore(), p = provider(n0), t = createLedgerSync({ store, rpc: p.rpc, trackFromStart: true, pageSize: 2, now: () => 5000 });
  await t.run(W); p.grow(n1 - n0); await t.run(W); return { store, p };
}
test('H1 a from-start wallet recovers its older transactions; the ORIGINAL checkpoint is preserved field by field', async () => {
  const { store, p } = await fromStartWallet(3, 5); const before = snap(await store.getState(W));
  assert.equal(before.mode, 'from-start'); assert.equal(store._ev.size, 1, 'only the post-start receive was indexed');
  const sync = createLedgerSync({ store, rpc: p.rpc, trackFromStart: false, pageSize: 2, maxTxPerRun: 100, now: () => 9000 });
  const r = await sync.run(W); assert.equal(r.history, true); assert.equal(r.status, 'complete');
  const st = await store.getState(W);
  assert.deepEqual(snap(st), before, 'newest / before / done / mode / startedAt / status untouched');
  assert.equal(st.hist.done, true); assert.equal(st.hist.status, 'complete'); assert.equal(store._ev.size, 4, '2 buys + sell + receive');
  const P = buildPositions(await store.events(W))[0]; assert.ok(Math.abs(P.realized - 1.5) < 1e-6); assert.equal(P.remainingQty, 57);
});
test('H2 interrupted history resumes from its own cursor; the original checkpoint stays intact throughout', async () => {
  const { store, p } = await fromStartWallet(3, 5); const before = snap(await store.getState(W));
  const mk = () => createLedgerSync({ store, rpc: p.rpc, trackFromStart: false, pageSize: 2, maxTxPerRun: 2, now: () => 9000 });
  const r1 = await mk().run(W); assert.equal(r1.status, 'partial'); let st = await store.getState(W); assert.equal(st.hist.done, false); assert.ok(st.hist.before); assert.deepEqual(snap(st), before);
  let guard = 0; let r; do { r = await mk().run(W); } while (r.status === 'partial' && ++guard < 10);
  st = await store.getState(W); assert.equal(st.hist.done, true); assert.deepEqual(snap(st), before); assert.equal(store._ev.size, 4);
});
test('H3 re-running after the history is complete reads nothing older and creates no duplicates', async () => {
  const { store, p } = await fromStartWallet(3, 5); const sync = createLedgerSync({ store, rpc: p.rpc, trackFromStart: false, pageSize: 2, maxTxPerRun: 100 });
  await sync.run(W); const n = store._ev.size; const c = p.calls.tx; await sync.run(W); assert.equal(store._ev.size, n); assert.equal(p.calls.tx, c, 'no transaction re-fetched');
});
test('H4 while track-from-start mode is on, the history pass never runs (older transactions are not read)', async () => {
  const { store, p } = await fromStartWallet(3, 5); const asked = []; const rpc = { ...p.rpc, signatures: async (w, o) => { asked.push(o.before); return p.rpc.signatures(w, o); } };
  await createLedgerSync({ store, rpc, trackFromStart: true, pageSize: 2 }).run(W); const st = await store.getState(W); assert.ok(!st.hist); assert.equal(store._ev.size, 1);
});
test('H5 two wallets keep separate histories', async () => {
  const a = await fromStartWallet(3, 5), store = a.store, W2 = 'WaLLetBbbbbbaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1';
  const s2 = createLedgerSync({ store, rpc: a.p.rpc, trackFromStart: false, pageSize: 2 }); await s2.run(W);
  assert.equal((await store.getState(W2)), null); assert.ok((await store.events(W)).length === 4); assert.equal((await store.events(W2)).length, 0);
});
