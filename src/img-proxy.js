/* r-img: token picture proxy. The app used to load Pump.fun / IPFS pictures through a free third-party image service that refuses when many phones ask at once.
 * This fetches a picture ONCE from an allow-listed image host, keeps a small copy in memory, and serves it to every phone.
 * Safety: https only, host must match the allow-list (no IPs, no ports, no redirects off the list), images only (no SVG), size and time capped,
 * total cache capped, and it is read-only. Never an open proxy. */
import { registerTrim } from './mem-guard.js';

const HOSTS = [
  /^(www\.)?ipfs\.io$/i, /^gateway\.pinata\.cloud$/i, /^[a-z0-9-]+\.mypinata\.cloud$/i, /^dweb\.link$/i, /^w3s\.link$/i, /^cf-ipfs\.com$/i,
  /^[a-z0-9]{40,80}\.ipfs\.(dweb\.link|w3s\.link|cf-ipfs\.com|nftstorage\.link)$/i, /^nftstorage\.link$/i, /^arweave\.net$/i,
  /^(dd|cdn)\.dexscreener\.com$/i, /^static\.jup\.ag$/i, /^img-v1\.raydium\.io$/i,
  /^(coin-images|assets)\.coingecko\.com$/i, /^raw\.githubusercontent\.com$/i, /^pump\.mypinata\.cloud$/i, /^images\.pump\.fun$/i, /^ipfs\.pump\.fun$/i,
];
const OK_TYPES = /^image\/(png|jpe?g|webp|gif|avif)$/i;
export function hostAllowed(h) { return typeof h === 'string' && h.length <= 120 && !/^[\d.]+$/.test(h) && !h.includes(':') && HOSTS.some(r => r.test(h)); }
export function parseTarget(u) {
  if (typeof u !== 'string' || u.length > 600) return null;
  let x; try { x = new URL(u); } catch { return null; }
  if (x.protocol !== 'https:' || x.port || x.username || x.password || !hostAllowed(x.hostname)) return null;
  return x;
}

export function createImgProxy({ fetchImpl = globalThis.fetch, now = Date.now, maxTotal = 40 * 1048576, maxEntry = 300 * 1024, maxFetch = 1024 * 1024, timeoutMs = 6000, negTtl = 60000, ttl = 6 * 3600 * 1000, maxInflight = 12, log = () => {} } = {}) {
  const cache = new Map();   /* url -> { at, type, bytes } or { at, neg:true } ; insertion order = oldest first */
  const inflight = new Map();
  let total = 0, active = 0;
  const drop = k => { const e = cache.get(k); if (e) { total -= e.bytes ? e.bytes.length : 0; cache.delete(k); } };
  const trim = (level = 1) => { let n = 0; const lim = level >= 2 ? 0 : maxTotal / 2; while (total > lim && cache.size) { drop(cache.keys().next().value); n++; } return n; };
  registerTrim(trim);
  async function grab(x, hops = 0) {
    const ctl = new AbortController(), tm = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const r = await fetchImpl(x.href, { signal: ctl.signal, redirect: 'manual', headers: { accept: 'image/*', 'user-agent': 'SaturnImg/1' } });
      if (r.status >= 300 && r.status < 400) {   /* follow a few redirects, but only to allow-listed hosts */
        const loc = r.headers.get('location'); if (!loc || hops >= 3) return null;
        const nx = parseTarget(new URL(loc, x).href); return nx ? grab(nx, hops + 1) : null;
      }
      if (!r.ok) return null;
      const type = String(r.headers.get('content-type') || '').split(';')[0].trim();
      if (!OK_TYPES.test(type)) return null;
      const cl = Number(r.headers.get('content-length')); if (cl > maxFetch) return null;
      const chunks = []; let n = 0;
      for await (const c of r.body) { n += c.length; if (n > maxFetch) { ctl.abort(); return null; } chunks.push(c); }
      return n ? { type, bytes: Buffer.concat(chunks) } : null;
    } catch { return null; } finally { clearTimeout(tm); }
  }
  /* returns { type, bytes } or null */
  async function get(u) {
    const x = parseTarget(u); if (!x) return { bad: true };
    const k = x.href, t = now(), e = cache.get(k);
    if (e && t - e.at < (e.neg ? negTtl : ttl)) { if (!e.neg) { cache.delete(k); cache.set(k, e); } return e.neg ? null : e; }
    if (inflight.has(k)) return inflight.get(k);
    if (active >= maxInflight) return { busy: true };
    active++;
    const p = (async () => {
      const img = await grab(x);
      if (!img) { drop(k); cache.set(k, { at: now(), neg: true }); if (cache.size > 4000) drop(cache.keys().next().value); return null; }
      const ent = { at: now(), type: img.type, bytes: img.bytes };
      if (img.bytes.length <= maxEntry) { drop(k); cache.set(k, ent); total += img.bytes.length; while (total > maxTotal && cache.size) drop(cache.keys().next().value); }
      return ent;
    })().finally(() => { active--; inflight.delete(k); });
    inflight.set(k, p); return p;
  }
  return { get, stats: () => ({ entries: cache.size, bytes: total, active }), trim };
}
