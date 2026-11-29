/* Read-only Hyperliquid info client (public market and account reads). It never trades and never signs: one fixed path, /info, with a plain query body. */
export function createHlInfo({ fetchImpl = globalThis.fetch, hlBase = 'https://api.hyperliquid.xyz', timeoutMs = 8000, onFail = () => {} } = {}) {
  return async function info(body) {
    try {
      const r = await fetchImpl(hlBase + '/info', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined });
      if (!r.ok) { onFail('http ' + r.status); return null; } return await r.json();
    } catch (e) { onFail(String(e && (e.name || e.message) || 'error').slice(0, 60)); return null; }
  };
}
