import test from 'node:test';
import assert from 'node:assert/strict';
import { createPulseHist } from '../src/pulse-hist.js';
test('prune deletes in small batches until nothing old is left', async () => {
  let left = 7000; const calls = [];
  const db = { query: async (sql, p) => { calls.push([sql, p]); const n = Math.min(left, p[1]); left -= n; return { rowCount: n, rows: [] }; } };
  const h = createPulseHist({ db, now: () => 1e12, keepMs: 1000 });
  await h.prune();
  assert.equal(left, 0);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(c => /LIMIT \$2/.test(c[0]) && c[1][0] === 1e12 - 1000));
});
test('prune never throws when the database fails', async () => {
  const h = createPulseHist({ db: { query: async () => { throw new Error('boom'); } }, now: () => 1e12 });
  await h.prune();
});
