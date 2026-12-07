/* Read-only Hyperliquid info client (public market and account reads). It never trades and never signs: one fixed path, /info, with a plain query body. */
export function createHlInfo({ fetchImpl = globalThis.fetch, hlBase = 'https://api.hyperliquid.xyz', timeoutMs = 8000, onFail = () => {} } = {}) {
  let coolUntil = 0;   /* a 429 pauses every read for 20 s: hammering a rate-limited IP only extends the limit */
  const info = async function info(body) {
    if (Date.now() < coolUntil) return null;
    try {
      const r = await fetchImpl(hlBase + '/info', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined });
      if (!r.ok) { if (r.status === 429) coolUntil = Date.now() + 20000; onFail('http ' + r.status); return null; } return await r.json();
    } catch (e) { onFail(String(e && (e.name || e.message) || 'error').slice(0, 60)); return null; }
  };
  info.cooling = () => Date.now() < coolUntil;   /* callers that can wait (Pulse checking) skip a turn instead of burning an item on a paused client */
  return info;
}
