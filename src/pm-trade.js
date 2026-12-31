/* r143 Saturn Prediction — Polymarket trading support (server side).
 *
 * What runs where (docs.polymarket.com, read 2026-11-22):
 *   - Orders are signed by the user's own Saturn EVM wallet IN THE BROWSER and posted from the browser to clob.polymarket.com with the user's
 *     own CLOB API credentials. Polymarket geoblocks by the requesting IP, and this server runs in Singapore (close-only), so the server
 *     must never place orders. There is no order, cancel, transfer or withdrawal code in this file.
 *   - Deposit-wallet creation and the one-time trading approvals go through Polymarket's gasless Relayer, which requires Saturn's
 *     Builder API key. The key/secret/passphrase stay HERE (env). This module computes the POLY_BUILDER_* HMAC headers ("remote builder
 *     signing", the pattern Polymarket documents) and ONLY for: WALLET-CREATE to the Deposit Wallet factory, WALLET batches whose calls are
 *     exactly the documented approval set, and read-only relayer status/nonce lookups. Anything else is refused, so Saturn's builder key
 *     cannot be used to move funds (r1010: except ONE pUSD transfer back to the signer's own EOA, see selfWithdrawAllowed). WALLET batches are additionally signed by the user's own wallet and verified on-chain by the deposit wallet.
 *   - Bridge: asks bridge.polymarket.com for the user's personal deposit addresses (funds arrive as pUSD in the user's Polymarket wallet).
 * Routes (prefix /v1/pm/x/): GET config · POST relayer-sign · POST bridge-deposit · GET bridge-assets · GET bridge-status?address=
 * Trading is OFF unless PM_TRADING_ENABLED=1 AND all three builder credentials are set. */
import { createHmac } from 'node:crypto';

export const PMX = Object.freeze({
  relayer: 'https://relayer-v2.polymarket.com', clob: 'https://clob.polymarket.com', bridge: 'https://bridge.polymarket.com', chainId: 137,
  factory: '0x00000000000Fb5C9ADea0298D729A0CB3823Cc07',
  pUSD: '0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB',
  ctf: '0x4D97DCd97eC945f40cF65F87097ACe5EA0476045',
  positionManager: '0x006F54F7f9A22e0000CC2AB60031000000ae9fEF',
  v2Exchange: '0xe3333700cA9d93003F00f0F71f8515005F6c00Aa',
  standardExchange: '0xE111180000d2663C0091e4f400237545B87B996B',
  negRiskExchange: '0xe2222d279d744050d28e00520010520000310F59',
  negRiskAdapter: '0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296',
  router: '0x12121212006e4CD160D18e3f00711DA5c3372600',
  ctfAdapter: '0xAdA100Db00Ca00073811820692005400218FcE1f',
  negRiskCtfAdapter: '0xadA2005600Dec949baf300f4C6120000bDB6eAab'
});
/* the documented approval set (docs.polymarket.com/trading/deposit-wallets "Approval Set"); selectors: approve 0x095ea7b3, setApprovalForAll 0xa22cb465 */
const lc = s => String(s || '').toLowerCase();
const APPROVE = '0x095ea7b3', SET_ALL = '0xa22cb465';
const ALLOWED_CALLS = Object.freeze([
  [PMX.pUSD, APPROVE, PMX.v2Exchange], [PMX.pUSD, APPROVE, PMX.standardExchange], [PMX.pUSD, APPROVE, PMX.negRiskExchange], [PMX.pUSD, APPROVE, PMX.negRiskAdapter],
  [PMX.ctf, SET_ALL, PMX.standardExchange], [PMX.ctf, SET_ALL, PMX.negRiskExchange], [PMX.ctf, SET_ALL, PMX.negRiskAdapter],
  [PMX.positionManager, SET_ALL, PMX.v2Exchange]
].map(([t, s, sp]) => [lc(t), s, lc(sp)]));
const ADDR = /^0x[0-9a-fA-F]{40}$/, HEXSIG = /^0x[0-9a-fA-F]{130,4000}$/, DIGITS = /^[0-9]{1,30}$/, TXID = /^[A-Za-z0-9_-]{1,100}$/, B32 = /^0x[0-9a-fA-F]{64}$/;

export function pmxConfig(env = process.env) {
  const key = env.POLY_BUILDER_API_KEY || '', secret = env.POLY_BUILDER_SECRET || '', pass = env.POLY_BUILDER_PASSPHRASE || '';
  const code = env.PM_BUILDER_CODE || '';
  return {
    requested: env.PM_TRADING_ENABLED === '1', hasCreds: !!(key && secret && pass),
    creds: key && secret && pass ? { key, secret, pass } : null,
    builderCode: B32.test(code) ? code.toLowerCase() : null, builderCodeInvalid: !!code && !B32.test(code)
  };
}

/* one call {target,value,data} -> allowed iff it is one entry of the approval set with value 0 */
export function callAllowed(c) {
  if (!c || typeof c !== 'object' || Object.keys(c).some(k => !['target', 'value', 'data'].includes(k))) return false;
  if (String(c.value) !== '0' || !ADDR.test(c.target || '') || typeof c.data !== 'string' || !/^0x[0-9a-fA-F]*$/.test(c.data)) return false;
  const d = c.data.toLowerCase(), sel = d.slice(0, 10), arg1 = '0x' + d.slice(34, 74), tail = d.slice(74);
  if (d.length !== 2 + 8 + 64 + 64) return false;
  if (d.slice(10, 34) !== '0'.repeat(24)) return false;
  if (!ALLOWED_CALLS.some(([t, s, sp]) => t === lc(c.target) && s === sel && sp === arg1)) return false;
  if (sel === SET_ALL) return tail === '0'.repeat(63) + '1';          /* setApprovalForAll(op, true) only */
  return /^[0-9a-f]{64}$/.test(tail);                                  /* approve(spender, amount) */
}

/* r1010 withdraw: ONE pUSD transfer(to, amount) whose recipient is the batch signer's OWN EOA (b.from) and nothing else. Funds can only go back to the wallet that signs the batch. */
export function selfWithdrawAllowed(calls, from) {
  if (!Array.isArray(calls) || calls.length !== 1 || !ADDR.test(from || '')) return false;
  const c = calls[0];
  if (!c || typeof c !== 'object' || Object.keys(c).some(k => !['target', 'value', 'data'].includes(k))) return false;
  if (String(c.value) !== '0' || lc(c.target) !== lc(PMX.pUSD) || typeof c.data !== 'string' || !/^0x[0-9a-fA-F]*$/.test(c.data)) return false;
  const d = c.data.toLowerCase();
  if (d.length !== 2 + 8 + 64 + 64 || d.slice(0, 10) !== '0xa9059cbb' || d.slice(10, 34) !== '0'.repeat(24)) return false;
  if ('0x' + d.slice(34, 74) !== lc(from)) return false;
  return /^[0-9a-f]{64}$/.test(d.slice(74)) && /[1-9a-f]/.test(d.slice(74));
}


/* r1162 CLAIM (redeem a settled, winning bet). Redeem has no recipient argument: Polymarket's Router / collateral adapters pay the pUSD to the calling deposit wallet itself.
   Allowed batch = 1 or 2 calls, always ending in exactly ONE redeem call:
     [optional] PositionManager.setApprovalForAll(Router,true)  | CTF.setApprovalForAll(CtfCollateralAdapter or NegRiskCtfCollateralAdapter,true)
     Router.redeem(bytes31,uint256,uint256 amount>0, outcomeIndex 0|1)   (selector 0xd217a3cc)
     | CtfCollateralAdapter / NegRiskCtfCollateralAdapter.redeemPositions(pUSD, 0x00..00, conditionId, [1,2])   (selector 0x01b7037c) */
const REDEEM_V2 = '0xd217a3cc', REDEEM_CTF = '0x01b7037c';
export function redeemBatchAllowed(calls) {
  if (!Array.isArray(calls) || calls.length < 1 || calls.length > 2) return false;
  let redeems = 0;
  calls.forEach((c, i) => {
    if (!c || typeof c !== 'object' || Object.keys(c).some(k => !['target', 'value', 'data'].includes(k)) || String(c.value) !== '0' || typeof c.data !== 'string' || !/^0x[0-9a-fA-F]*$/.test(c.data)) { redeems = -99; return; }
    const d = c.data.toLowerCase(), t = lc(c.target), sel = d.slice(0, 10), W = n => d.slice(10 + 64 * n, 10 + 64 * (n + 1));
    if (sel === SET_ALL) {
      const ok = d.length === 2 + 8 + 128 && W(1) === '0'.repeat(63) + '1' && i === 0 && calls.length === 2 &&
        ((t === lc(PMX.positionManager) && '0x' + W(0).slice(24) === lc(PMX.router) && W(0).slice(0, 24) === '0'.repeat(24)) ||
         (t === lc(PMX.ctf) && W(0).slice(0, 24) === '0'.repeat(24) && ['0x' + W(0).slice(24)].some(a => a === lc(PMX.ctfAdapter) || a === lc(PMX.negRiskCtfAdapter))));
      if (!ok) redeems = -99; return;
    }
    if (sel === REDEEM_V2 && t === lc(PMX.router) && i === calls.length - 1) {
      const ok = d.length === 2 + 8 + 192 && /^[0-9a-f]{62}00$/.test(W(0)) && /^0{63}[01]$/.test(W(1)) && /^[0-9a-f]{64}$/.test(W(2)) && /[1-9a-f]/.test(W(2));
      if (ok) redeems++; else redeems = -99; return;
    }
    if (sel === REDEEM_CTF && (t === lc(PMX.ctfAdapter) || t === lc(PMX.negRiskCtfAdapter)) && i === calls.length - 1) {
      const ok = d.length === 2 + 8 + 64 * 7 && '0x' + W(0).slice(24) === lc(PMX.pUSD) && W(0).slice(0, 24) === '0'.repeat(24) && W(1) === '0'.repeat(64) && /^[0-9a-f]{64}$/.test(W(2)) &&
        W(3) === '0'.repeat(62) + '80' && W(4) === '0'.repeat(63) + '2' && W(5) === '0'.repeat(63) + '1' && W(6) === '0'.repeat(63) + '2';
      if (ok) redeems++; else redeems = -99; return;
    }
    redeems = -99;
  });
  return redeems === 1;
}

/* validate a relayer request the browser wants Saturn's builder headers for */
export function validateRelayer(method, path, body) {
  if (method === 'GET') {
    if (body) return 'get_has_body';
    let u; try { u = new URL(path, PMX.relayer); } catch { return 'bad_path'; }
    if (u.origin !== PMX.relayer || u.hash) return 'bad_path';
    const q = u.searchParams;
    if (u.pathname === '/v1/account/transactions/params') return [...q.keys()].sort().join() === 'address,type' && ADDR.test(q.get('address')) && q.get('type') === 'WALLET' ? null : 'bad_query';
    if (u.pathname === '/transaction') return [...q.keys()].join() === 'id' && TXID.test(q.get('id')) ? null : 'bad_query';
    const m = /^\/v1\/account\/transactions\/([A-Za-z0-9_-]{1,100})$/.exec(u.pathname); if (m && !u.search) return null;
    return 'path_not_allowed';
  }
  if (method !== 'POST' || path !== '/submit') return 'path_not_allowed';
  let b; try { b = JSON.parse(body); } catch { return 'bad_json'; }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return 'bad_json';
  if (lc(b.to) !== lc(PMX.factory)) return 'wrong_factory';
  if (!ADDR.test(b.from || '')) return 'bad_from';
  if (b.metadata != null && (typeof b.metadata !== 'string' || b.metadata.length > 120)) return 'bad_metadata';
  if (b.type === 'WALLET-CREATE') return Object.keys(b).every(k => ['type', 'from', 'to', 'metadata'].includes(k)) ? null : 'unexpected_field';
  if (b.type !== 'WALLET') return 'type_not_allowed';
  if (!Object.keys(b).every(k => ['type', 'from', 'to', 'nonce', 'signature', 'metadata', 'depositWalletParams'].includes(k))) return 'unexpected_field';
  if (!DIGITS.test(String(b.nonce)) || !HEXSIG.test(b.signature || '')) return 'bad_signature';
  const p = b.depositWalletParams;
  if (!p || typeof p !== 'object' || !ADDR.test(p.depositWallet || '') || !DIGITS.test(String(p.deadline)) || !Array.isArray(p.calls)) return 'bad_params';
  if (Object.keys(p).some(k => !['depositWallet', 'deadline', 'calls'].includes(k))) return 'unexpected_field';
  if (p.calls.length < 1 || p.calls.length > ALLOWED_CALLS.length) return 'bad_calls';
  if (!selfWithdrawAllowed(p.calls, b.from) && !redeemBatchAllowed(p.calls) && !p.calls.every(callAllowed)) return 'call_not_allowed';
  return null;
}

export function builderHeaders(creds, ts, method, path, body) {
  const msg = String(ts) + method + path + (body || '');
  const sig = createHmac('sha256', Buffer.from(creds.secret, 'base64')).update(msg).digest('base64').replace(/\+/g, '-').replace(/\//g, '_');
  return { POLY_BUILDER_API_KEY: creds.key, POLY_BUILDER_TIMESTAMP: String(ts), POLY_BUILDER_PASSPHRASE: creds.pass, POLY_BUILDER_SIGNATURE: sig };
}

export function createPmTrade({ env = process.env, fetchImpl = globalThis.fetch, limiter, now = Date.now, log = () => {}, metrics = null, timeoutMs = 10000, maxBody = 16 * 1024 } = {}) {
  const C = pmxConfig(env);
  const enabled = C.requested && C.hasCreds;
  const reason = enabled ? null : !C.requested ? 'Prediction trading is switched off on the server (PM_TRADING_ENABLED is not 1).' : 'Saturn’s Polymarket Builder API key is not configured on the server.';
  if (C.builderCodeInvalid) log('pm_trade_config', { warning: 'PM_BUILDER_CODE is not a 0x-prefixed bytes32; ignored' });
  log('pm_trade_config', { enabled, requested: C.requested, builderCreds: C.hasCreds, builderCode: !!C.builderCode });

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const len = Number(req.headers['content-length']); if (Number.isFinite(len) && len > maxBody) return reject(Object.assign(new Error('body_too_large'), { code: 413 }));
      let size = 0; const chunks = []; const t = setTimeout(() => reject(Object.assign(new Error('body_timeout'), { code: 408 })), 5000);
      req.on('data', c => { size += c.length; if (size > maxBody) { clearTimeout(t); reject(Object.assign(new Error('body_too_large'), { code: 413 })); req.destroy(); } else chunks.push(c); });
      req.on('end', () => { clearTimeout(t); resolve(Buffer.concat(chunks).toString('utf8')); });
      req.on('error', e => { clearTimeout(t); reject(e); });
    });
  }
  async function upstream(url, init) {
    const ac = new AbortController(), timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const r = await fetchImpl(url, { ...init, redirect: 'error', credentials: 'omit', signal: ac.signal });
      const txt = await r.text(); let v = null; try { v = JSON.parse(txt); } catch {}
      if (!r.ok || v == null) { log('pm_trade_upstream_failure', { host: new URL(url).host, path: new URL(url).pathname, status: r.status }); const e = new Error('upstream_' + r.status); e.status = r.status; throw e; }
      return v;
    } finally { clearTimeout(timer); }
  }
  const assetsCache = { at: 0, v: null };

  async function handle(req, path, q, ip) {
    try {
      if (path === '/v1/pm/x/config') {
        if (req.method !== 'GET') return [405, { ok: false, error: 'method_not_allowed' }];
        return [200, { ok: true, trading: { enabled, reason, builderCode: C.builderCode, chainId: PMX.chainId, clob: PMX.clob, relayer: PMX.relayer, contracts: { factory: PMX.factory, pUSD: PMX.pUSD, ctf: PMX.ctf, positionManager: PMX.positionManager, v2Exchange: PMX.v2Exchange, standardExchange: PMX.standardExchange, negRiskExchange: PMX.negRiskExchange, negRiskAdapter: PMX.negRiskAdapter } } }];
      }
      if (req.method !== 'POST' && path !== '/v1/pm/x/bridge-assets' && path !== '/v1/pm/x/bridge-status') return [405, { ok: false, error: 'method_not_allowed' }];
      if (path === '/v1/pm/x/relayer-sign') {
        if (!enabled) return [503, { ok: false, error: 'trading_disabled', reason }];
        if (limiter && limiter(ip + '|pmx-sign', 40)) return [429, { ok: false, error: 'rate_limited' }];
        let r; try { r = JSON.parse(await readBody(req)); } catch (e) { return [e.code || 400, { ok: false, error: e.code ? e.message : 'bad_json' }]; }
        const method = r && r.method, p = r && r.path, body = r && r.body != null ? r.body : '';
        if (!['GET', 'POST'].includes(method) || typeof p !== 'string' || p.length > 300 || typeof body !== 'string') return [400, { ok: false, error: 'bad_request' }];
        const bad = validateRelayer(method, p, body);
        if (bad) { metrics?.inc('pmx_sign_refused'); log('pm_trade_sign_refused', { reason: bad, method, path: p.split('?')[0] }); return [403, { ok: false, error: 'not_allowed', reason: bad }]; }
        metrics?.inc('pmx_sign');
        return [200, { ok: true, headers: builderHeaders(C.creds, Math.floor(now() / 1000), method, p, body) }];
      }
      if (path === '/v1/pm/x/bridge-deposit') {
        if (limiter && limiter(ip + '|pmx-bridge', 10)) return [429, { ok: false, error: 'rate_limited' }];
        let r; try { r = JSON.parse(await readBody(req)); } catch (e) { return [e.code || 400, { ok: false, error: e.code ? e.message : 'bad_json' }]; }
        if (!r || !ADDR.test(r.address || '') || Object.keys(r).length !== 1) return [400, { ok: false, error: 'bad_address' }];
        const headers = { 'content-type': 'application/json', accept: 'application/json' }; if (C.builderCode) headers['X-Builder-Code'] = C.builderCode;
        const v = await upstream(PMX.bridge + '/deposit', { method: 'POST', headers, body: JSON.stringify({ address: r.address }) });
        /* keep only address-shaped values the app shows; nothing is sent anywhere by Saturn */
        const src = v && typeof v.address === 'object' && v.address ? v.address : v;
        const out = {}; for (const k of ['evm', 'svm', 'btc', 'tron']) { const a = src && src[k]; if (typeof a === 'string' && /^[A-Za-z0-9]{20,120}$/.test(a)) out[k] = a; }
        if (!Object.keys(out).length) return [502, { ok: false, error: 'bridge_unexpected_response' }];
        return [200, { ok: true, wallet: r.address, addresses: out, note: v && typeof v.note === 'string' ? v.note.slice(0, 300) : null, source: 'polymarket bridge deposit addresses' }];
      }
      if (path === '/v1/pm/x/bridge-assets') {
        if (req.method !== 'GET') return [405, { ok: false, error: 'method_not_allowed' }];
        if (limiter && limiter(ip + '|pmx-assets', 30)) return [429, { ok: false, error: 'rate_limited' }];
        if (!assetsCache.v || now() - assetsCache.at > 600000) { assetsCache.v = await upstream(PMX.bridge + '/supported-assets', { method: 'GET', headers: { accept: 'application/json' } }); assetsCache.at = now(); }
        return [200, { ok: true, assets: assetsCache.v, source: 'polymarket:bridge/supported-assets' }];
      }
      if (path === '/v1/pm/x/bridge-status') {
        /* r143.2: read-only progress of a deposit sent to a bridge address (Polymarket: GET /status/{address}; poll every 10-30 s) */
        if (req.method !== 'GET') return [405, { ok: false, error: 'method_not_allowed' }];
        if (limiter && limiter(ip + '|pmx-bstatus', 60)) return [429, { ok: false, error: 'rate_limited' }];
        const a = String(q.get('address') || '');
        if (!(ADDR.test(a) || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a))) return [400, { ok: false, error: 'bad_address' }];
        const v = await upstream(PMX.bridge + '/status/' + encodeURIComponent(a) + '?limit=20', { method: 'GET', headers: { accept: 'application/json' } });
        const ST = new Set(['DEPOSIT_DETECTED', 'PROCESSING', 'ORIGIN_TX_CONFIRMED', 'SUBMITTED', 'COMPLETED', 'FAILED']);
        const txs = (v && Array.isArray(v.transactions) ? v.transactions : []).slice(0, 20).map(t => ({
          status: ST.has(t && t.status) ? t.status : 'UNKNOWN', fromChainId: String(t && t.fromChainId || '').slice(0, 30), fromTokenAddress: String(t && t.fromTokenAddress || '').slice(0, 64),
          fromAmountBaseUnit: /^[0-9]{1,40}$/.test(String(t && t.fromAmountBaseUnit)) ? String(t.fromAmountBaseUnit) : null, toTokenAddress: String(t && t.toTokenAddress || '').slice(0, 64),
          txHash: typeof (t && t.txHash) === 'string' && /^[0-9A-Za-z]{20,100}$/.test(t.txHash) ? t.txHash : null, createdTimeMs: Number.isFinite(Number(t && t.createdTimeMs)) ? Number(t.createdTimeMs) : null }));
        return [200, { ok: true, address: a, transactions: txs }];
      }
      return [404, { ok: false, error: 'not_found' }];
    } catch (e) {
      metrics?.inc('pmx_error');
      if (e && (e.status === 429 || e.status === 503)) return [503, { ok: false, error: 'polymarket_busy' }];
      log('pm_trade_request_failed', { route: path, status: Number.isInteger(e && e.status) ? e.status : null, name: e && e.name || 'Error' });
      return [502, { ok: false, error: 'polymarket_unavailable' }];
    }
  }
  return Object.freeze({ handle, enabled, reason, builderCode: C.builderCode });
}
