import test from 'node:test';
import assert from 'node:assert/strict';
import { sweepMap, registerTrim, trimAll } from '../src/mem-guard.js';

test('sweepMap drops expired entries, keeps fresh ones, respects cap', () => {
  const m = new Map([['a', { at: 0, ttl: 10 }], ['b', { at: 95, ttl: 10 }], ['c', { at: 99, ttl: 10 }]]);
  sweepMap(m, 100); assert.deepEqual([...m.keys()], ['b', 'c']);
  sweepMap(m, 100, { cap: 1 }); assert.deepEqual([...m.keys()], ['c']);
  const k = new Map([['x', { at: 0, ttl: 10 }]]); sweepMap(k, 100, { keep: 200 }); assert.equal(k.size, 1);
});

test('trimAll runs every registered trim', () => {
  let n = 0; const off = registerTrim(l => { n += l; return 3; });
  assert.equal(trimAll(2) >= 3, true); assert.equal(n, 2); off();
});
