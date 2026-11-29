import test from 'node:test'; import assert from 'node:assert/strict';
import { createLedgerSync, createMemoryStore } from '../src/ledger-sync.js';
const W = '7XGVo8SdqUeTP7dFgj3xC7PcmMA6wet4srqnSqnjCSSv';
const S = n => String(n).padStart(70, '5');             /* valid base58-looking signatures */
test('first sight sets the starting line and reads nothing older; later runs only read newer signatures', async () => {
  const chain = [S(3), S(2), S(1)];                       /* newest first */
  const asked = []; const rpc = { signatures: async (w, { before, limit }) => { asked.push({ before, limit }); const i = before ? chain.indexOf(before) + 1 : 0; return chain.slice(i, i + limit).map(signature => ({ signature })); }, tx: async () => null };
  const store = createMemoryStore(); const sync = createLedgerSync({ store, rpc, trackFromStart: true, now: () => 1000 });
  const r1 = await sync.run(W); assert.equal(r1.status, 'tracking'); assert.equal(asked.length, 1); assert.equal(asked[0].limit, 1); assert.ok(!asked[0].before);
  let st = await store.getState(W); assert.equal(st.newest, S(3)); assert.equal(st.done, true); assert.equal(st.startedAt, 1000);
  chain.unshift(S(4)); asked.length = 0; await sync.run(W);   /* a new transaction arrives */
  assert.ok(!asked.some(a => a.before === S(3)), 'never pages before the starting line');
  st = await store.getState(W); assert.equal(st.newest, S(4)); assert.equal(st.done, true);
});
