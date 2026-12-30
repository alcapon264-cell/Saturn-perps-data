import test from 'node:test';
import assert from 'node:assert/strict';
import { createPulseHist } from '../src/pulse-hist.js';
const DAY = 86400000;
test('prune sweeps backwards in bounded time windows and never uses an unbounded ORDER BY scan', async () => {
  const calls = [];
  const db = { query: async (sql, p) => { calls.push([sql, p]); return { rowCount: 0, rows: [] }; } };
  const h = createPulseHist({ db, now: () => 1e12, keepMs: 1000 });
  for (let i = 0; i < 400; i++) await h.prune();
  assert.ok(calls.length > 3);
  assert.ok(calls.every(c => /at >= \$1 AND at < \$2/.test(c[0]) && !/ORDER BY/.test(c[0]) && c[1][0] < c[1][1]));
  assert.equal(calls[0][1][1], 1e12 - 1000);                       /* starts at the cutoff */
  for (let i = 1; i < 5; i++) assert.equal(calls[i][1][1], calls[i - 1][1][0]);   /* each window continues where the last stopped */
  assert.ok(calls.every(c => c[1][0] >= 1e12 - 1000 - 60 * DAY));  /* never goes past the 60 day floor */
});
test('after a timeout the window halves and the job rests, then continues', async () => {
  let fail = true; const calls = [];
  const db = { query: async (sql, p) => { calls.push(p); if (fail) { fail = false; throw new Error('canceling statement due to statement timeout'); } return { rowCount: 5, rows: [] }; } };
  const logs = [];
  const h = createPulseHist({ db, now: () => 1e12, keepMs: 1000, log: m => logs.push(m) });
  await h.prune();
  assert.match(logs[0], /prune failed/);
  const w1 = calls[0][1] - calls[0][0];
  for (let i = 0; i < 3; i++) await h.prune();          /* resting: no queries */
  assert.equal(calls.length, 1);
  await h.prune();
  assert.ok(calls.length > 1);
  assert.ok(calls[1][1] - calls[1][0] <= w1 / 2 + 1);
});
test('prune never throws when the database fails', async () => {
  const h = createPulseHist({ db: { query: async () => { throw new Error('boom'); } }, now: () => 1e12 });
  await h.prune();
});
