/* r320 Gas sponsor: Saturn pays the Arbitrum gas for a trader's first Hyperliquid deposit, so small wallets never see a gas top-up charge.
 * The sponsor key is generated on the server, stored AES-256-GCM encrypted (server secret) and is never returned. Only its ADDRESS is public (to fund it).
 * Limits: one top-up per wallet, a daily cap, the wallet must already hold >= minUsdc USDC on Arbitrum (so throw-away addresses get nothing),
 * and it only tops up wallets that really lack gas. If the sponsor wallet runs low the answer is `sponsor_empty` and the app falls back to charging the user. */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import * as H from './vendor/hlsign.mjs';

const ARB_CHAIN = 42161n;
const ARB_USDC = '0xaf88d065e77c8cc2239327c5edb3a432268e5831';
const hex = b => Buffer.from(b).toString('hex');
const unhex = h => Uint8Array.from(Buffer.from(String(h).replace(/^0x/, ''), 'hex'));

const num = v => { v = BigInt(v); if (v === 0n) return Buffer.alloc(0); let h = v.toString(16); if (h.length % 2) h = '0' + h; return Buffer.from(h, 'hex'); };
/* minimal RLP (only what a type-2 transaction needs) */
function rlpLen(n, off) { if (n < 56) return Buffer.from([off + n]); const b = num(n); return Buffer.concat([Buffer.from([off + 55 + b.length]), b]); }
function rlp(x) {
  if (Array.isArray(x)) { const p = Buffer.concat(x.map(rlp)); return Buffer.concat([rlpLen(p.length, 0xc0), p]); }
  const b = Buffer.isBuffer(x) ? x : Buffer.from(x);
  if (b.length === 1 && b[0] < 0x80) return b;
  return Buffer.concat([rlpLen(b.length, 0x80), b]);
}

export function signTransfer(privHex, { nonce, maxPriority, maxFee, gas, to, value }) {
  const body = [num(ARB_CHAIN), num(nonce), num(maxPriority), num(maxFee), num(gas), Buffer.from(unhex(to)), num(value), Buffer.alloc(0), []];
  const digest = H._internals.keccak_256(Buffer.concat([Buffer.from([2]), rlp(body)]));
  const s = H.signDigest(privHex, digest), yp = s.v - 27;
  const raw = Buffer.concat([Buffer.from([2]), rlp([...body, num(yp), num(BigInt(s.r)), num(BigInt(s.s))])]);
  return { raw: '0x' + raw.toString('hex'), hash: '0x' + hex(H._internals.keccak_256(raw)) };
}

const encKey = secret => createHash('sha256').update('saturn-gas-sponsor|' + secret).digest();
export function sealKey(secret, priv) { const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', encKey(secret), iv), ct = Buffer.concat([c.update(priv, 'utf8'), c.final()]); return [iv, c.getAuthTag(), ct].map(b => b.toString('base64')).join('.'); }
export function openKey(secret, enc) { const [iv, tag, ct] = String(enc).split('.').map(s => Buffer.from(s, 'base64')), d = createDecipheriv('aes-256-gcm', encKey(secret), iv); d.setAuthTag(tag); return Buffer.concat([d.update(ct), d.final()]).toString('utf8'); }

export function createGasSponsor({ enabled, secret, store, arb, now = Date.now, wei = 30000000000000n, dailyMax = 60, minUsdc = 5, log = () => {} }) {
  const WEI = BigInt(wei), on = !!enabled && String(secret || '').length >= 32;
  let key = null, mutex = Promise.resolve(), balCache = { t: 0, v: 0n };
  const pad32 = a => a.toLowerCase().replace(/^0x/, '').padStart(64, '0');
  async function loadKey() {
    if (key) return key;
    const row = await store.gasKeyGet();
    if (row) { key = { priv: openKey(secret, row.enc), address: row.address }; return key; }
    const priv = H.newPrivateKey(), address = H.addressOf(priv).toLowerCase();
    await store.gasKeyInit(address, sealKey(secret, priv));
    const again = await store.gasKeyGet();   /* another instance may have won the insert: use whatever is stored */
    key = { priv: openKey(secret, again.enc), address: again.address }; return key;
  }
  async function balance(force) {
    if (!force && now() - balCache.t < 30000) return balCache.v;
    const k = await loadKey(); const v = BigInt(await arb('eth_getBalance', [k.address, 'latest']) || '0x0'); balCache = { t: now(), v }; return v;
  }
  /* public status: only the address and whether it can still pay */
  let lastSt = '';
  const note = (k, o) => { const t = k + JSON.stringify(o); if (t !== lastSt) { lastSt = t; log('gas_sponsor_status', { state: k, ...o }); } };   /* logs only when the state changes; never any key */
  async function status() {
    if (!on) return { enabled: false };
    try { const k = await loadKey(), b = await balance(), left = Number(b / WEI); note('ok', { wei: b.toString(), topUps: left }); return { enabled: true, address: k.address, available: left >= 3, topUps: left }; }
    catch (e) { note('error', { why: String((e && e.message) || e).slice(0, 80) }); return { enabled: true, available: false, topUps: 0 }; }
  }
  async function grant(user) {
    if (!on) return { ok: false, error: 'sponsor_off' };
    const w = user.toLowerCase();
    const [u, e] = await Promise.all([arb('eth_call', [{ to: ARB_USDC, data: '0x70a08231' + pad32(w) }, 'latest']), arb('eth_getBalance', [w, 'latest'])]);
    if (BigInt(e || '0x0') >= WEI / 2n) return { ok: true, already: true };   /* it already has enough gas: nothing to send */
    if (Number(BigInt(u || '0x0')) / 1e6 < minUsdc) return { ok: false, error: 'needs_usdc', message: 'Add USDC to your Saturn Wallet first.' };
    if (await store.gasGrantCount24h() >= dailyMax) return { ok: false, error: 'sponsor_daily_cap' };
    if ((await balance(true)) < WEI * 3n) return { ok: false, error: 'sponsor_empty' };
    const claimed = await store.gasGrantClaim(w, WEI.toString());
    if (!claimed) { const g = await store.gasGrantGet(w); return g && g.state === 'sent' ? { ok: true, already: true, txHash: g.tx_hash } : { ok: false, error: 'already_used' }; }
    const run = mutex.then(async () => {
      const k = await loadKey();
      const [nonceH, gp, est] = await Promise.all([arb('eth_getTransactionCount', [k.address, 'pending']), arb('eth_gasPrice', []), arb('eth_estimateGas', [{ from: k.address, to: w, value: '0x' + WEI.toString(16) }]).catch(() => null)]);
      const price = BigInt(gp || '0x0') * 2n + 1000000n, gas = est ? BigInt(est) * 13n / 10n : 120000n;
      if (BigInt(await arb('eth_getBalance', [k.address, 'latest'])) < WEI + price * gas) throw Object.assign(new Error('empty'), { code: 'sponsor_empty' });
      const t = signTransfer(k.priv, { nonce: BigInt(nonceH), maxPriority: 0n, maxFee: price, gas, to: w, value: WEI });
      const sent = await arb('eth_sendRawTransaction', [t.raw]);
      return sent || t.hash;
    });
    mutex = run.catch(() => {});
    try { const tx = await run; await store.gasGrantDone(w, 'sent', tx); balCache.t = 0; log('gas_sponsor', { state: 'sent' }); return { ok: true, sent: true, txHash: tx }; }
    catch (e) { await store.gasGrantRelease(w).catch(() => {}); log('gas_sponsor', { state: 'failed' }); return { ok: false, error: e && e.code === 'sponsor_empty' ? 'sponsor_empty' : 'sponsor_failed' }; }
  }
  if (on) setTimeout(() => { loadKey().then(k => log('gas_sponsor_address', { address: k.address })).catch(() => {}); }, 3000).unref();   /* the address is public (it is where you send ETH); the key is never logged */
  return { grant, status, enabled: on };
}
