/* r320 Saturn gas sponsor: pure unit tests (in-memory store, mock Arbitrum RPC, throw-away TEST keys). Nothing here touches a network. */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as H from '../src/vendor/hlsign.mjs';
import { createGasSponsor, signTransfer, sealKey, openKey } from '../src/gas-sponsor.js';

const SECRET = 'x'.repeat(40);
function memStore() {
  let key = null; const g = new Map();
  return { g,
    async gasKeyGet() { return key; }, async gasKeyInit(address, enc) { key = key || { address, enc }; },
    async gasGrantCount24h() { return g.size; }, async gasGrantClaim(w, wei) { if (g.has(w)) return false; g.set(w, { state: 'pending', wei }); return true; },
    async gasGrantGet(w) { return g.get(w) || null; }, async gasGrantDone(w, state, tx) { Object.assign(g.get(w), { state, tx_hash: tx }); },
    async gasGrantRelease(w) { if (g.get(w) && g.get(w).state !== 'sent') g.delete(w); } };
}
function rpc({ sponsorEth = 0.01, usdc = 20, eth = 0 } = {}) {
  const calls = []; let sponsor = null;
  const f = async (m, p) => { calls.push([m, p]);
    if (m === 'eth_call') return '0x' + BigInt(Math.round(usdc * 1e6)).toString(16);
    if (m === 'eth_getBalance') return '0x' + BigInt(Math.round((String(p[0]).toLowerCase() === sponsor ? sponsorEth : eth) * 1e18)).toString(16);
    if (m === 'eth_getTransactionCount') return '0x7';
    if (m === 'eth_gasPrice') return '0x5f5e100';
    if (m === 'eth_estimateGas') return '0x7d00';
    if (m === 'eth_sendRawTransaction') return '0x' + 'ab'.repeat(32);
    return null; };
  return { f, calls, setSponsor(a) { sponsor = a.toLowerCase(); } };
}
const USER = H.addressOf(H.newPrivateKey()).toLowerCase();
const mk = (r, o = {}) => { const st = memStore(); const s = createGasSponsor({ enabled: true, secret: SECRET, store: st, arb: async (m, p) => { if (!r._set) { r._set = true; } return r.f(m, p); }, wei: 30000000000000n, dailyMax: 3, ...o }); return { s, st }; };

test('key is encrypted at rest and round-trips; wrong secret fails', () => {
  const k = H.newPrivateKey(), e = sealKey(SECRET, k);
  assert.ok(!e.includes(k.slice(2, 20))); assert.equal(openKey(SECRET, e), k); assert.throws(() => openKey('y'.repeat(40), e));
});
/* independent check: decode the raw transaction with a test-local RLP reader, rebuild the signing digest, recover the signer */
function items(buf) { const out = []; let i = 0; while (i < buf.length) { const b = buf[i]; let hs, len;
  if (b < 0x80) { hs = 0; len = 1; } else if (b < 0xb8) { hs = 1; len = b - 0x80; } else if (b < 0xc0) { const n = b - 0xb7; hs = 1 + n; len = parseInt(buf.slice(i + 1, i + 1 + n).toString('hex'), 16); }
  else if (b < 0xf8) { hs = 1; len = b - 0xc0; } else { const n = b - 0xf7; hs = 1 + n; len = parseInt(buf.slice(i + 1, i + 1 + n).toString('hex'), 16); }
  out.push({ whole: buf.slice(i, i + hs + len), body: buf.slice(i + hs, i + hs + len), list: b >= 0xc0 }); i += hs + len; } return out; }
test('signed transfer is a valid EIP-1559 tx whose signature recovers to the sponsor address', () => {
  const k = H.newPrivateKey(), a = H.addressOf(k), t = signTransfer(k, { nonce: 7n, maxPriority: 0n, maxFee: 200000000n, gas: 40000n, to: USER, value: 30000000000000n });
  assert.match(t.raw, /^0x02[0-9a-f]+$/); assert.match(t.hash, /^0x[0-9a-f]{64}$/);
  const raw = Buffer.from(t.raw.slice(2), 'hex'), top = items(raw.slice(1)); assert.equal(top.length, 1); const f = items(top[0].body); assert.equal(f.length, 12);
  assert.equal(parseInt(f[0].body.toString('hex'), 16), 42161); assert.equal(f[1].body.toString('hex'), '07'); assert.equal('0x' + f[5].body.toString('hex'), USER); assert.equal(BigInt('0x' + f[6].body.toString('hex')), 30000000000000n);
  const unsigned = Buffer.concat(f.slice(0, 9).map(x => x.whole)), n = unsigned.length, hdr = n < 56 ? Buffer.from([0xc0 + n]) : Buffer.concat([Buffer.from([0xf7 + String(n.toString(16).length % 2 ? (n.toString(16).length + 1) / 2 : n.toString(16).length / 2).length * 0 + Math.ceil(n.toString(16).length / 2)]), Buffer.from(n.toString(16).padStart(Math.ceil(n.toString(16).length / 2) * 2, '0'), 'hex')]);
  const digest = H._internals.keccak_256(Buffer.concat([Buffer.from([2]), hdr, unsigned]));
  const yp = f[9].body.length ? f[9].body[0] : 0, rec = H.recoverAddress(digest, { v: 27 + yp, r: '0x' + f[10].body.toString('hex'), s: '0x' + f[11].body.toString('hex') });
  assert.equal(rec.toLowerCase(), a.toLowerCase());
  assert.equal(t.hash, '0x' + Buffer.from(H._internals.keccak_256(raw)).toString('hex'));
});
test('off by default: grants nothing and exposes no address', async () => {
  const { s } = mk(rpc(), { enabled: false }); assert.deepEqual(await s.status(), { enabled: false }); assert.equal((await s.grant(USER)).error, 'sponsor_off');
});
test('status shows the address (never the key) and how many top-ups are left', async () => {
  const r = rpc(), { s } = mk(r), st = await s.status(); r.setSponsor(st.address);
  assert.match(st.address, /^0x[0-9a-f]{40}$/); assert.equal(st.available, false); assert.ok(!JSON.stringify(st).match(/priv|enc|key/i));
});
test('sends once per wallet; second ask is not charged again', async () => {
  const r = rpc(), { s } = mk(r); r.setSponsor((await s.status()).address);
  const a = await s.grant(USER); assert.equal(a.ok, true); assert.equal(a.sent, true);
  const b = await s.grant(USER); assert.equal(b.ok, true); assert.equal(b.already, true);
  assert.equal(r.calls.filter(c => c[0] === 'eth_sendRawTransaction').length, 1);
});
test('wallet with no USDC gets nothing (blocks throw-away addresses)', async () => {
  const r = rpc({ usdc: 0 }), { s } = mk(r); r.setSponsor((await s.status()).address);
  assert.equal((await s.grant(USER)).error, 'needs_usdc'); assert.equal(r.calls.filter(c => c[0] === 'eth_sendRawTransaction').length, 0);
});
test('wallet that already has gas is not topped up', async () => {
  const r = rpc({ eth: 0.001 }), { s } = mk(r); r.setSponsor((await s.status()).address);
  assert.equal((await s.grant(USER)).already, true); assert.equal(r.calls.filter(c => c[0] === 'eth_sendRawTransaction').length, 0);
});
test('daily cap stops the spend', async () => {
  const r = rpc(), { s } = mk(r, { dailyMax: 2 }); r.setSponsor((await s.status()).address);
  for (let i = 0; i < 2; i++) assert.equal((await s.grant(H.addressOf(H.newPrivateKey()))).ok, true);
  assert.equal((await s.grant(H.addressOf(H.newPrivateKey()))).error, 'sponsor_daily_cap');
});
test('empty sponsor wallet falls back (sponsor_empty) and sends nothing', async () => {
  const r = rpc({ sponsorEth: 0 }), { s } = mk(r); r.setSponsor((await s.status()).address);
  assert.equal((await s.grant(USER)).error, 'sponsor_empty'); assert.equal(r.calls.filter(c => c[0] === 'eth_sendRawTransaction').length, 0);
});
test('a failed send frees the wallet to try again', async () => {
  const r = rpc(), { s, st } = mk(r); r.setSponsor((await s.status()).address);
  const orig = r.f; r.f = async (m, p) => { if (m === 'eth_sendRawTransaction') throw new Error('rpc'); return orig(m, p); };
  assert.equal((await s.grant(USER)).error, 'sponsor_failed'); assert.equal(st.g.size, 0);
});
