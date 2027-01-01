import test from 'node:test'; import assert from 'node:assert/strict';
import { createSolRpc } from '../src/ledger-rpc.js';
import { createLedgerSync, createMemoryStore } from '../src/ledger-sync.js';
const URL = 'https://x.example/?api-key=SECRET';
const W = '11111111111111111111111111111111';
const mk = seq => { let i = 0, t = 0; const waits = [], at = []; const f = async () => { at.push(t); const s = seq[Math.min(i++, seq.length - 1)]; return { status: s.status, ok: s.status < 300, headers: { get: () => null }, json: async () => s.body }; };
  return { f, waits, at, sleep: async ms => { waits.push(ms); t += ms; }, now: () => t }; };
test('minGapMs spaces requests, even ones started together', async () => {
  const m = mk([{ status: 200, body: { result: 1 } }]); const r = createSolRpc({ fetchImpl: m.f, url: URL, sleep: m.sleep, now: m.now, rand: () => 0, minGapMs: 300 });
  await Promise.all([r.balance('a'), r.balance('b'), r.balance('c')]);
  assert.deepEqual(m.waits, [300, 300], 'first goes at once; the fake clock moves on during each wait, so the queued two wait 300 ms each, one after the other');
  assert.equal(m.now(), 600);
});
test('after a 429 every caller waits, the wait doubles, and it resets after a success', async () => {
  const m = mk([{ status: 429 }, { status: 429 }, { status: 200, body: { result: 1 } }, { status: 200, body: { result: 1 } }]);
  const r = createSolRpc({ fetchImpl: m.f, url: URL, sleep: m.sleep, now: m.now, rand: () => 0, cooldownMs: 3000 });
  assert.equal(await r.balance('a'), 1);
  assert.ok(m.at[1] >= 3000 && m.at[2] >= m.at[1] + 6000, 'cool-down 3 s then 6 s: ' + m.at.join(','));
  const t0 = m.now(); await r.balance('b'); assert.equal(m.now(), t0, 'no extra wait after a success');
});
test('defaults keep the old behaviour (no pacing waits)', async () => {
  const m = mk([{ status: 200, body: { result: 1 } }]); const r = createSolRpc({ fetchImpl: m.f, url: URL, sleep: m.sleep, now: m.now });
  await Promise.all([r.balance('a'), r.balance('b')]); assert.deepEqual(m.waits, []);
});
test('a wallet the provider keeps refusing is not marked failed and keeps its place', async () => {
  const st = createMemoryStore(); const e = new Error('rpc http 429'); e.rateLimited = true;
  const sigs = Array.from({ length: 3 }, (_, i) => String(i + 1).repeat(88).slice(0, 88).replace(/[0Il]/g, 'A'));
  const rpc = { signatures: async () => sigs.map(signature => ({ signature })), tx: async () => { throw e; } };
  const sync = createLedgerSync({ store: st, rpc, trackFromStart: false });
  const r = await sync.run(W); assert.equal(r.status, 'partial'); assert.equal(r.rateLimited, true);
  const s = await st.getState(W); assert.equal(s.status, 'partial'); assert.deepEqual(s.failed, {}); assert.equal(s.done, false);
});
