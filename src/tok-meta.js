/* Token profile resolution (name, symbol, picture, description) keyed ONLY by the mint address.
 * Providers, tried in order until a name and a picture are both known (every answer is checked against the mint it was asked for):
 *   1. the live Pump.fun stream (src/tok-live.js): name, symbol, metadata uri
 *   2. the metadata uri JSON itself (ipfs://, ar://, https; IPFS read from three gateways at once)
 *   3. Pump.fun's public coin endpoint (only for mints ending in "pump")
 *   4. on-chain: Token-2022 "tokenMetadata" extension, else the Metaplex Token Metadata account (read-only RPC; LEDGER_RPC_URL if set, else the public RPC)
 *   5. Jupiter token search, 6. DexScreener token profile (both match on the exact mint)
 * Nothing is invented: a field no provider returned stays null. Results are cached per mint (good 6 h, partial 90 s, miss 3 min, provider error 30 s);
 * a host that answers 429 is left alone for `coolMs` (r843: the shared server address was being blocked by IPFS gateways, Jupiter and others because every miss kept asking again); IPFS reads rotate over several gateways;
 * upstream lookups run at most `conc` at a time; a mint with no picture reports why to onMiss(mint, reasons). Nothing is stored on disk. */
import { createHash } from 'node:crypto';
import { b58decode, b58encode } from './solana.js';

const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const PUMP_COIN = 'https://frontend-api-v3.pump.fun/coins/';
const JUP_SEARCH = 'https://lite-api.jup.ag/tokens/v2/search?query=';
const DEX_TOKEN = 'https://api.dexscreener.com/tokens/v1/solana/';
const ST_TOKEN = 'https://data.solanatracker.io/tokens/';
const IPFS_GW = ['https://ipfs.io/ipfs/', 'https://gateway.pinata.cloud/ipfs/', 'https://dweb.link/ipfs/', 'https://cf-ipfs.com/ipfs/', 'https://w3s.link/ipfs/', 'https://nftstorage.link/ipfs/', 'https://4everland.io/ipfs/'];
const PUBLIC_RPC = 'https://api.mainnet-beta.solana.com';
const META_PROGRAM = 'metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s';
const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const okHost = h => !!h && !/^(localhost|.*\.local|.*\.internal)$/i.test(h) && !/^[\d.]+$/.test(h) && !h.includes(':') && !h.startsWith('[') && h.includes('.');
const cleanTxt = v => typeof v === 'string' ? v.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 40) || null : null;
const cleanDesc = v => typeof v === 'string' ? v.replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, 280) || null : null;
const okImg = v => { if (typeof v !== 'string' || v.length > 400) return null; try { const u = new URL(v); return u.protocol === 'https:' && okHost(u.hostname) ? u.href : null; } catch { return null; } };
/* ipfs://<cid>[/path], ipfs://ipfs/<cid>, ar://<txid> -> https gateway urls; anything else is returned untouched */
export const fixUri = v => typeof v !== 'string' ? v : v.trim()
  .replace(/^ipfs:\/\/(?:ipfs\/)?/i, 'https://ipfs.io/ipfs/').replace(/^ar:\/\//i, 'https://arweave.net/');

/* ---- ed25519 curve test + program-derived address (Metaplex metadata account), pure BigInt, no dependencies ---- */
const P = (1n << 255n) - 19n;
const mod = (a, m = P) => ((a % m) + m) % m;
const pow = (b, e, m = P) => { let r = 1n; b = mod(b, m); while (e > 0n) { if (e & 1n) r = r * b % m; b = b * b % m; e >>= 1n; } return r; };
const D = mod(-121665n * pow(121666n, P - 2n));
export function onCurve(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length !== 32) return false;
  let y = 0n; for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(i === 31 ? bytes[i] & 0x7f : bytes[i]);
  if (y >= P) return false;
  const y2 = y * y % P, num = mod(y2 - 1n), den = mod(D * y2 + 1n);
  if (den === 0n) return false;
  const x2 = num * pow(den, P - 2n) % P;
  return x2 === 0n || pow(x2, (P - 1n) / 2n) === 1n;
}
export function metadataPda(mint) {
  const prog = b58decode(META_PROGRAM), m = b58decode(mint);
  for (let bump = 255; bump >= 0; bump--) {
    const h = createHash('sha256').update('metadata').update(prog).update(m).update(Uint8Array.of(bump)).update(prog).update('ProgramDerivedAddress').digest();
    if (!onCurve(h)) return b58encode(Uint8Array.from(h));
  }
  return null;
}
/* Metaplex Metadata account: key u8, update authority 32, mint 32, then Borsh strings name / symbol / uri. Returns null unless the account is for THIS mint. */
export function parseMetaplex(buf, mint) {
  try {
    if (!(buf instanceof Uint8Array) || buf.length < 69) return null;
    const m = b58decode(mint); for (let i = 0; i < 32; i++) if (buf[33 + i] !== m[i]) return null;
    let o = 65; const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const str = max => { const n = dv.getUint32(o, true); if (n > max || o + 4 + n > buf.length) throw new Error('len'); const s = Buffer.from(buf.subarray(o + 4, o + 4 + n)).toString('utf8').replace(/\0+$/g, '').trim(); o += 4 + n; return s; };
    return { name: str(200), symbol: str(50), uri: str(400) };
  } catch { return null; }
}

export function createTokMeta({ fetchImpl = globalThis.fetch, now = Date.now, tok = () => null, rpcUrl = '', onMiss = null, stKey = '', okTtl = 6 * 3600e3, badTtl = 10 * 60e3, partTtl = 3 * 60e3, coolMs = 30e3, soonTtl = 25e3, errTtl = 3 * 60e3,   /* r710: a failed lookup (timeout, 429) waits 3 min before trying again (was 30 s) */ cap = 20000, perCall = 12, conc = 4, wait = 2500 } = {}) {
  const C = new Map();   /* mint -> { at, ttl, v:{name,symbol,image,description}|null } */
  const inflight = new Map();
  const rpc = /^https:\/\/[^\s]+$/.test(String(rpcUrl || '')) ? String(rpcUrl) : PUBLIC_RPC;
  const stat = { lookups: 0, withPicture: 0, noPicture: 0, h429: Object.create(null), since: now() };   /* r855: counters for the admin page */
  const cool = new Map();   /* host -> time until which it is not asked (it answered 429) */
  const cooled = h => { const u = cool.get(h); if (u && u > now()) return true; if (u) cool.delete(h); return false; };
  let ipfsRr = 0;
  let running = 0; const waiters = [];
  const slot = async () => { if (running >= conc) await new Promise(r => waiters.push(r)); running++; };
  const free = () => { running--; const w = waiters.shift(); if (w) w(); };

  /* every provider call returns { j } on success, or { why } (why starts with "err:" for a transient failure: timeout, 429, 5xx, network) */
  async function getJson(url, { method = 'GET', body = null, max = 65536, headers = null } = {}) {
    let u; try { u = new URL(url); } catch { return { why: 'bad_url' }; }
    if (u.protocol !== 'https:' || !okHost(u.hostname)) return { why: 'blocked_host' };
    if (cooled(u.hostname)) return { why: 'err:cooldown' };
    const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 4000);
    try {
      const r = await fetchImpl(u.href, { method, signal: ac.signal, headers: { accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}), ...(headers || {}) }, body, redirect: 'follow' });
      if (!r) return { why: 'err:no_response' };
      if (r.status === 429) { cool.set(u.hostname, now() + coolMs); stat.h429[u.hostname] = (stat.h429[u.hostname] || 0) + 1; return { why: 'err:429' }; }
      if (!r.ok) return { why: (r.status >= 500 ? 'err:' : '') + 'http_' + r.status };
      const txt = await r.text(); if (!txt) return { why: 'empty' }; if (txt.length > max) return { why: 'too_large' };
      try { return { j: JSON.parse(txt) }; } catch { return { why: 'bad_json' }; }
    } catch (e) { return { why: 'err:' + (e && e.name === 'AbortError' ? 'timeout' : 'network') }; } finally { clearTimeout(t); }
  }
  /* IPFS gateways are often slow; the same content is asked from three public gateways at once and the first good answer wins */
  async function getFast(url) {
    const m = /\/ipfs\/([A-Za-z0-9]{40,80})(\/[^?#]*)?/.exec(String(url || '')); if (!m) return getJson(url);
    const path = m[1] + (m[2] || ''), pool = IPFS_GW.map(g => g + path), all = [url, ...pool.filter(g => g !== url)];
    /* the original address first, then rotate over the other gateways, leaving out any that is cooling down; three at a time */
    const ok = all.filter(g => { try { return !cooled(new URL(g).hostname); } catch { return false; } });
    const start = ipfsRr++ % Math.max(1, ok.length), rot = [...ok.slice(start), ...ok.slice(0, start)];
    const urls = [...new Set([ok.includes(url) ? url : null, ...rot].filter(Boolean))].slice(0, 3); if (!urls.length) return { why: 'err:cooldown' };
    return new Promise(res => { let left = urls.length, done = false, last = { why: 'empty' };
      for (const u of urls) getJson(u).then(r => { if (r.j && typeof r.j === 'object') { if (!done) { done = true; res(r); } } else if (!r.why.startsWith('err:') || last.why === 'empty') last = r; else last = r.why.startsWith('err:') ? r : last; }).finally(() => { if (--left === 0 && !done) res(last); }); });
  }
  const imgOf = j => { const f = Array.isArray(j.properties && j.properties.files) ? j.properties.files.find(x => x && typeof x.uri === 'string' && (!x.type || /^image\//i.test(x.type))) : null;
    for (const c of [j.image, j.image_uri, j.imageUri, j.properties && j.properties.image, f && f.uri, j.icon, j.logo]) { const u = okImg(fixUri(c)); if (u) return u; } return null; };

  /* read one metadata uri -> { name, symbol, image, description } fields that the JSON really has */
  async function readUri(uri, why) {
    const u = fixUri(uri); if (typeof u !== 'string' || !/^https:\/\//i.test(u)) { why.push('uri_unsupported'); return null; }
    const r = await getFast(u); if (!r.j || typeof r.j !== 'object' || Array.isArray(r.j)) { why.push('uri_' + (r.why || 'not_object')); return null; }
    const out = { name: cleanTxt(r.j.name), symbol: cleanTxt(r.j.symbol), image: imgOf(r.j), description: cleanDesc(r.j.description) };
    if (!out.image) why.push('uri_json_no_image'); return out;
  }
  async function onChain(mint, why) {
    let pda; try { pda = metadataPda(mint); } catch { pda = null; }
    const keys = pda ? [mint, pda] : [mint];
    const r = await getJson(rpc, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getMultipleAccounts', params: [keys, { encoding: 'jsonParsed', commitment: 'confirmed' }] }), max: 262144 });
    if (!r.j) { why.push('rpc_' + r.why); return null; }
    const vals = r.j.result && Array.isArray(r.j.result.value) ? r.j.result.value : null; if (!vals) { why.push('rpc_' + (r.j.error ? 'error' : 'bad_shape')); return null; }
    const [ma, pa] = vals;
    if (!ma) { why.push('mint_account_missing'); return null; }
    /* Token-2022: name / symbol / uri live in the mint's own tokenMetadata extension */
    try { const ex = ma.owner === TOKEN_2022 && ma.data && ma.data.parsed && ma.data.parsed.info && Array.isArray(ma.data.parsed.info.extensions) ? ma.data.parsed.info.extensions.find(e => e && e.extension === 'tokenMetadata') : null;
      if (ex && ex.state && ex.state.mint === mint) return { name: cleanTxt(ex.state.name), symbol: cleanTxt(ex.state.symbol), uri: String(ex.state.uri || ''), via: 'token2022' }; } catch {}
    if (pa && pa.owner === META_PROGRAM && Array.isArray(pa.data) && typeof pa.data[0] === 'string') {
      const p = parseMetaplex(Uint8Array.from(Buffer.from(pa.data[0], 'base64')), mint);
      if (p) return { name: cleanTxt(p.name), symbol: cleanTxt(p.symbol), uri: p.uri, via: 'metaplex' };
      why.push('metaplex_mint_mismatch'); return null;
    }
    why.push(ma.owner === TOKEN_2022 ? 'token2022_no_metadata' : 'no_metaplex_account'); return null;
  }

  async function one(mint) {
    const why = []; let name = null, symbol = null, image = null, description = null, uri = null;   /* r1034: the metadata link is kept too, from whichever provider knows it, and sent with the feed */
    const take = o => { if (!o) return; name = name || o.name || null; symbol = symbol || o.symbol || null; image = image || o.image || null; description = description || o.description || null; };
    const live = (() => { try { const t = tok(); return t && t.meta ? t.meta([mint])[mint] : null; } catch { return null; } })();
    if (live) { name = cleanTxt(live.name); symbol = cleanTxt(live.symbol); if (live.uri) { uri = live.uri; take(await readUri(live.uri, why)); } }
    const pumpStep = async () => {
    if (!image || !name) {
      const r = await getJson(PUMP_COIN + mint);
      if (r.j && typeof r.j === 'object' && r.j.mint === mint) { take({ name: cleanTxt(r.j.name), symbol: cleanTxt(r.j.symbol), image: okImg(fixUri(r.j.image_uri)), description: cleanDesc(r.j.description) }); if (typeof r.j.metadata_uri === 'string' && /^https:\/\//.test(r.j.metadata_uri)) uri = uri || r.j.metadata_uri; if (!image && r.j.metadata_uri) take(await readUri(r.j.metadata_uri, why)); }
      else why.push('pump_' + (r.j ? 'mint_mismatch' : r.why));
    }
    };
    /* r769: Solana Tracker (Saturn's paid key, its own quota): the free sources above are often rate-limited (429) for the server's shared IP */
    if ((!image || !name) && stKey) {
      const r = await getJson(ST_TOKEN + mint, { max: 1048576, headers: { 'x-api-key': stKey } }); const t = r.j && r.j.token;
      if (t && typeof t === 'object' && (!t.mint || t.mint === mint)) take({ name: cleanTxt(t.name), symbol: cleanTxt(t.symbol), image: okImg(fixUri(t.image)), description: cleanDesc(t.description) });
      else why.push('st_' + (r.j ? 'no_token' : r.why));
    }
    if (mint.endsWith('pump')) await pumpStep();   /* vanity-suffixed Pump.fun mints: ask Pump.fun first; older Pump.fun coins are asked after the chain and Jupiter */
    if (!image || !name) { const oc = await onChain(mint, why); if (oc) { name = name || oc.name; symbol = symbol || oc.symbol; { const fu = fixUri(oc.uri); if (typeof fu === 'string' && /^https:\/\//.test(fu)) uri = uri || fu; } if (!image && oc.uri) take(await readUri(oc.uri, why)); } }
    if (!image || !name) {
      const r = await getJson(JUP_SEARCH + mint); const a = r.j && Array.isArray(r.j) ? r.j.find(x => x && x.id === mint) : null;
      if (a) take({ name: cleanTxt(a.name), symbol: cleanTxt(a.symbol), image: okImg(a.icon) }); else why.push('jup_' + (r.j ? 'no_match' : r.why));
    }
    if (!mint.endsWith('pump')) await pumpStep();
    if (!image) {
      const r = await getJson(DEX_TOKEN + mint, { max: 262144 }); const a = r.j && Array.isArray(r.j) ? r.j.find(x => x && x.baseToken && x.baseToken.address === mint) : null;
      if (a) take({ name: cleanTxt(a.baseToken.name), symbol: cleanTxt(a.baseToken.symbol), image: okImg(a.info && a.info.imageUrl) }); else why.push('dex_' + (r.j ? 'no_pair' : r.why));
    }
    const v = name || symbol || image || uri ? { name, symbol, image, description, uri } : null;
    const transient = !image && why.some(w => w.includes('err:'));
    if (!image && onMiss) { try { onMiss(mint, why, !!v); } catch {} }
    const soon = transient && why.filter(w => w.includes('err:')).every(w => w.includes('cooldown'));
    return { v, transient, soon };
  }
  const ttlOf = (v, transient, soon) => soon ? soonTtl : transient ? errTtl : v && v.image ? okTtl : v ? partTtl : badTtl;
  const fresh = (c, t) => c && t - c.at < c.ttl;
  function get(mint) {
    const c = C.get(mint), t = now();
    if (fresh(c, t)) return Promise.resolve(c.v);
    if (inflight.has(mint)) return inflight.get(mint);
    const p = (async () => { await slot(); try { return await one(mint); } finally { free(); } })().catch(() => ({ v: null, transient: true }))
      .then(({ v, transient, soon }) => { stat.lookups++; if (v && v.image) stat.withPicture++; else if (!transient) stat.noPicture++; C.delete(mint); C.set(mint, { at: now(), ttl: ttlOf(v, transient, soon), v }); if (C.size > cap) C.delete(C.keys().next().value); return v; }).finally(() => inflight.delete(mint));
    inflight.set(mint, p); return p;
  }
  /* returns what is known now; looks up at most perCall new coins per request (the browser asks again for the rest) */
  async function resolve(mints) {
    const list = [...new Set(mints.filter(m => typeof m === 'string' && MINT.test(m)))].slice(0, 50), out = {}, t = now(); let started = 0; const jobs = [];
    for (const m of list) { const c = C.get(m);
      if (fresh(c, t)) { if (c.v) out[m] = c.v; continue; }
      if (started >= perCall && !inflight.has(m)) continue; started++; jobs.push(get(m).then(v => { if (v) out[m] = v; })); }
    /* answer within `wait` ms with what is known; lookups that are still running keep going in the background and fill the cache for the next ask */
    if (jobs.length) await Promise.race([Promise.all(jobs), new Promise(r => { const h = setTimeout(r, wait); if (h && h.unref) h.unref(); })]);
    const snap = { ...out}; return { meta: snap, pending: list.filter(m => !(m in snap) && !(fresh(C.get(m), now()) && !C.get(m).v)).length };
  }
  const stats = () => { const t = now(); return { sinceMs: t - stat.since, lookups: stat.lookups, withPicture: stat.withPicture, noPicture: stat.noPicture, hosts429: { ...stat.h429 }, cooling: [...cool].filter(([, u]) => u > t).map(([h]) => h), cached: C.size }; };
  return Object.freeze({ resolve, stats, _C: C });
}
