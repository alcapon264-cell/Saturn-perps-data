// MOCKED provider (no live blockchain). Version-1 transactions: the ledger asks for them, and signatures that ran out of retries before the fix get more attempts without losing any record.
import test from 'node:test'; import assert from 'node:assert/strict';
import { createSolRpc } from '../src/ledger-rpc.js';
import { createLedgerSync, createMemoryStore } from '../src/ledger-sync.js';
const W = 'WaLLetAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1', S = '5' + 'A'.repeat(69) + 'a';
test('V1 getTransaction is requested with maxSupportedTransactionVersion 1', async () => {
  let body; const rpc = createSolRpc({ url: 'https://example.invalid/rpc', fetchImpl: async (u, o) => { body = JSON.parse(o.body); return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ result: null }) }; } });
  await rpc.tx(S); assert.equal(body.method, 'getTransaction'); assert.equal(body.params[1].maxSupportedTransactionVersion, 1);
});
test('V2 a signature stuck at the old retry limit gets extra attempts once; its record and counter are kept', async () => {
  const store = createMemoryStore(); await store.saveState(W, { newest: S, before: null, done: true, mode: 'from-start', failed: { [S]: 8 }, status: 'complete-with-gaps', err: null, txCount: 0, eventCount: 0, updatedAt: 1 });
  let asked = 0; const rpc = { signatures: async () => [], tx: async () => { asked++; throw new Error('rpc Transaction version (1) is not supported'); } };
  const sync = createLedgerSync({ store, rpc, trackFromStart: true, maxRetries: 8 });
  await sync.run(W); assert.equal(asked, 1, 'retried after the epoch bump'); let st = await store.getState(W);
  assert.equal(st.failed[S], 9, 'counter kept and incremented, record not deleted'); assert.equal(st.extra, 8); assert.equal(st.epoch, 1);
  for (let i = 0; i < 10; i++) await sync.run(W); st = await store.getState(W); assert.equal(st.extra, 8, 'the extra attempts are granted only once'); assert.ok(st.failed[S] <= 16);
});
