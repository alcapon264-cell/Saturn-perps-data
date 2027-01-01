/* r225 read-only Solana JSON-RPC client for the ledger backfill (getSignaturesForAddress, getTransaction). The URL comes from the server's
 * LEDGER_RPC_URL env (never from a request, never sent to the browser). https only. Finalized commitment, versioned transactions supported.
 * r279: 429 / 5xx / timeout / network errors are retried with exponential backoff + jitter (Retry-After honoured). Every call is measured
 * (status, rpc error code, latency, retries, 429 count, per-method counts) in stats(); error text never contains the URL or key. */
export function createSolRpc({ fetchImpl, url, timeoutMs = 15000, attempts = 4, baseMs = 500, maxWaitMs = 8000, sleep = ms => new Promise(r => setTimeout(r, ms)), now = Date.now, rand = Math.random, minGapMs = 0, cooldownMs = 0 }) {
  if (typeof url !== 'string' || !/^https:\/\/[a-z0-9.-]+(?::\d{1,5})?(?:\/[^\s]*)?$/i.test(url)) throw new Error('ledger_rpc_url_must_be_https');
  let id = 1;
  /* r-ledger pacing (both default off, so other users of this client behave as before): minGapMs = shortest gap between any two requests on this client (slots are reserved
   * synchronously, so concurrent callers queue up instead of bursting); cooldownMs = after a 429 every caller waits cooldownMs, doubling up to 60 s, and the wait resets on the next success. */
  let nextAt = 0, coolUntil = 0, cool = 0;
  async function pace() { const t = now(), at = Math.max(nextAt, coolUntil, t); nextAt = at + minGapMs; if (at - t > 0) await sleep(at - t); }
  const st = { requests: 0, ok: 0, http429: 0, http5xx: 0, rpcErrors: 0, timeouts: 0, network: 0, retries: 0, failed: 0, latencySum: 0, lastStatus: null, lastRpcCode: null, lastError: null, since: now(), byMethod: {}, recent: [] };
  const safe = s => String(s == null ? '' : s).replace(/https?:\/\/\S+/gi, '[url]').replace(/(api[-_]?key=)[^&\s]+/gi, '$1[x]').slice(0, 100);
  async function once(method, params) {
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), timeoutMs), t0 = now();
    const m = st.byMethod[method] || (st.byMethod[method] = { n: 0, ok: 0, e429: 0 }); m.n++; st.requests++;
    try {
      const r = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: id++, method, params }), signal: ctl.signal });
      st.lastStatus = r.status; st.latencySum += now() - t0;
      if (r.status === 429) { st.http429++; m.e429++; if (cooldownMs > 0) { cool = cool ? Math.min(cool * 2, 60000) : cooldownMs; coolUntil = Math.max(coolUntil, now() + cool); } const ra = Number(r.headers && r.headers.get && r.headers.get('retry-after')); const e = new Error('rpc http 429'); e.retry = true; e.wait = ra > 0 ? Math.min(ra * 1000, maxWaitMs) : 0; throw e; }
      if (r.status >= 500) { st.http5xx++; const e = new Error('rpc http ' + r.status); e.retry = true; throw e; }
      if (!r.ok) throw new Error('rpc http ' + r.status);
      const j = await r.json();
      if (j.error) { st.rpcErrors++; st.lastRpcCode = j.error.code; const e = new Error('rpc ' + safe(j.error.message || j.error.code)); e.retry = [-32005, -32004, -32603].includes(j.error.code) || /rate|limit|too many|timeout|try again/i.test(String(j.error.message)); throw e; }
      m.ok++; st.ok++; cool = 0; return j.result;
    } catch (e) {
      if (e && e.name === 'AbortError') { st.timeouts++; const x = new Error('rpc timeout'); x.retry = true; throw x; }
      if (e && e.retry === undefined && !/^rpc /.test(e.message || '')) { st.network++; const x = new Error('rpc network ' + safe(e.message)); x.retry = true; throw x; }
      throw e;
    } finally { clearTimeout(t); }
  }
  async function call(method, params) {
    let last;
    for (let a = 0; a < attempts; a++) {
      try { await pace(); return await once(method, params); }
      catch (e) { last = e; st.lastError = safe(e.message); if (!e.retry || a === attempts - 1) break; st.retries++;
        await sleep(Math.min(maxWaitMs, Math.max(e.wait || 0, baseMs * 2 ** a) + Math.floor(rand() * baseMs))); }
    }
    if (last && /\b429\b/.test(String(last.message))) last.rateLimited = true;   /* still refused after every retry: callers stop and try later instead of marking transactions as failed */
    st.failed++; st.recent.push({ method, error: safe(last && last.message), t: now() }); if (st.recent.length > 20) st.recent.shift(); throw last;
  }
  return { raw: call, signatures: (w, { before, limit = 100 } = {}) => call('getSignaturesForAddress', [w, { limit, commitment: 'finalized', ...(before ? { before } : {}) }]),
    balance: w => call('getBalance', [w, { commitment: 'confirmed' }]),
    tx: sig => call('getTransaction', [sig, { encoding: 'json', commitment: 'finalized', maxSupportedTransactionVersion: 1 }]),   /* 1: version-1 transactions are returned too (with 0 the node answers "Transaction version (1) is not supported" and those trades were skipped) */
    stats: () => ({ ...st, byMethod: JSON.parse(JSON.stringify(st.byMethod)), avgLatencyMs: st.requests ? Math.round(st.latencySum / st.requests) : 0, secs: Math.max(1, (now() - st.since) / 1000), rps: +(st.requests / Math.max(1, (now() - st.since) / 1000)).toFixed(2) }) };
}
