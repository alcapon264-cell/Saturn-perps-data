import test from 'node:test'; import assert from 'node:assert/strict';
import { createSolRpc } from '../src/ledger-rpc.js';
const URL = 'https://x.example/?api-key=SECRET';
const mk = seq => { let i = 0; const waits = []; const f = async () => { const s = seq[Math.min(i++, seq.length - 1)]; if (s instanceof Error) throw s; return { status: s.status, ok: s.status < 300, headers: { get: () => s.ra || null }, json: async () => s.body }; }; return { f, waits, sleep: async ms => waits.push(ms), calls: () => i }; };
test('429 is retried with growing backoff then succeeds', async () => {
  const m = mk([{ status: 429 }, { status: 429 }, { status: 200, body: { result: [1] } }]);
  const r = createSolRpc({ fetchImpl: m.f, url: URL, sleep: m.sleep, rand: () => 0 });
  assert.deepEqual(await r.signatures('w'), [1]); assert.deepEqual(m.waits, [500, 1000]);
  const s = r.stats(); assert.equal(s.http429, 2); assert.equal(s.retries, 2); assert.equal(s.ok, 1);
});
test('Retry-After is honoured and persistent 429 is reported, not swallowed', async () => {
  const m = mk([{ status: 429, ra: '3' }]); const r = createSolRpc({ fetchImpl: m.f, url: URL, sleep: m.sleep, rand: () => 0 });
  await assert.rejects(() => r.tx('s'), /429/); assert.equal(m.calls(), 4); assert.equal(m.waits[0], 3000); assert.equal(r.stats().failed, 1);
});
test('network error retried; secrets never appear in errors/stats', async () => {
  const m = mk([new Error('fetch failed https://x.example/?api-key=SECRET'), { status: 200, body: { result: null } }]);
  const r = createSolRpc({ fetchImpl: m.f, url: URL, sleep: m.sleep, rand: () => 0 }); assert.equal(await r.tx('s'), null);
  assert.ok(!JSON.stringify(r.stats()).includes('SECRET'));
  const m2 = mk([new Error('fetch failed https://x.example/?api-key=SECRET')]); const r2 = createSolRpc({ fetchImpl: m2.f, url: URL, sleep: m2.sleep, rand: () => 0 });
  await assert.rejects(() => r2.tx('s'), e => !/SECRET/.test(e.message)); assert.ok(!JSON.stringify(r2.stats()).includes('SECRET'));
});
test('non-retryable rpc error fails immediately', async () => {
  const m = mk([{ status: 200, body: { error: { code: -32602, message: 'invalid params' } } }]); const r = createSolRpc({ fetchImpl: m.f, url: URL, sleep: m.sleep });
  await assert.rejects(() => r.tx('s'), /invalid params/); assert.equal(m.calls(), 1);
});
