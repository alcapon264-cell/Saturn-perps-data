/* Read-only Hyperliquid info client (public market and account reads). It never trades and never signs: one fixed path, /info, with a plain query body. */
export function createHlInfo({ fetchImpl = globalThis.fetch, hlBase = 'https://api.hyperliquid.xyz', timeoutMs = 8000, onFail = () => {}, fallbackUrl = '' } = {}) {
  let coolUntil = 0;   /* a 429 pauses every read for 20 s: hammering a rate-limited IP only extends the limit */
  /* Hyperliquid limits requests per IP and this server's IP is often limited: the same read-only query goes through Saturn's other backend (different egress IPs). */
  let fbCool = 0;
  const viaFallback = async body => {
    if (!fallbackUrl || Date.now() < fbCool) return null;
    try {
      const r = await fetchImpl(fallbackUrl, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined });
      if (r.ok) return await r.json();
      if (r.status === 429 || r.status >= 500) fbCool = Date.now() + 10000;
    } catch { fbCool = Date.now() + 10000; }
    return null;
  };
  const info = async function info(body) {
    if (Date.now() < coolUntil) return viaFallback(body);
    try {
      const r = await fetchImpl(hlBase + '/info', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined });
      if (!r.ok) { const j = await viaFallback(body); if (j != null) return j; if (r.status === 429) coolUntil = Date.now() + 20000; onFail('http ' + r.status); return null; } return await r.json();
    } catch (e) { const j = await viaFallback(body); if (j != null) return j; onFail(String(e && (e.name || e.message) || 'error').slice(0, 60)); return null; }
  };
  info.cooling = () => Date.now() < coolUntil && (!fallbackUrl || Date.now() < fbCool);   /* callers that can wait (Pulse checking) skip a turn instead of burning an item on a paused client */
  return info;
}
