import test from 'node:test';
import assert from 'node:assert/strict';
import { createAdmin } from '../src/admin.js';
const TOK = 'x'.repeat(30);
test('admin is off (404) unless a code of 24+ characters is set', () => {
  assert.equal(createAdmin({ token: '' }).authorize('Bearer abc', '1.1.1.1'), 404);
  assert.equal(createAdmin({ token: 'short' }).authorize('Bearer short', '1.1.1.1'), 404);
});
test('right code passes, wrong or missing code is refused, too many tries are limited', () => {
  let n = 0; const a = createAdmin({ token: TOK, limiter: () => ++n > 3 });
  assert.equal(a.authorize('Bearer ' + TOK, 'ip'), 200);
  assert.equal(a.authorize('Bearer nope', 'ip'), 401);
  assert.equal(a.authorize('', 'ip'), 401);
  assert.equal(a.authorize('Bearer ' + TOK, 'ip'), 429);
});
test('events: only known kinds/reasons/nets are counted; counts show up in the overview', async () => {
  const t = Date.UTC(2026, 11, 25, 12); const a = createAdmin({ token: TOK, now: () => t });
  assert.equal(a.record({ kind: 'launch_ok', net: 'sol' }), true);
  assert.equal(a.record({ kind: 'launch_fail', reason: 'no_sol' }), true);
  assert.equal(a.record({ kind: 'launch_fail', reason: 'no_sol' }), true);
  assert.equal(a.record({ kind: 'hack' }), false);
  assert.equal(a.record({ kind: 'launch_fail', reason: '<script>' }), false);
  assert.equal(a.record({ kind: 'swap_ok', net: 'mars' }), false);
  assert.equal(a.record(null), false);
  const o = await a.overview();
  assert.equal(o.events.today.c.launch_ok, 1); assert.equal(o.events.today.c.launch_fail, 2); assert.equal(o.events.today.r['launch_fail|no_sol'], 2);
  assert.equal(o.events.daily.length, 14);
});
test('only the last 14 days are kept', () => {
  let t = Date.UTC(2026, 0, 1); const a = createAdmin({ token: TOK, now: () => t });
  for (let i = 0; i < 20; i++) { a.record({ kind: 'signin' }); t += 864e5; }
  assert.equal(a._days.size, 14);
});
