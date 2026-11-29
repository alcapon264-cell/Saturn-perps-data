/* r225 read-only Solana JSON-RPC client for the ledger backfill (getSignaturesForAddress, getTransaction). The URL comes from the server's
 * LEDGER_RPC_URL env (never from a request, never sent to the browser). https only. Finalized commitment, versioned transactions supported. */
export function createSolRpc({ fetchImpl, url, timeoutMs = 15000 }) {
  if (typeof url !== 'string' || !/^https:\/\/[a-z0-9.-]+(?::\d{1,5})?(?:\/[^\s]*)?$/i.test(url)) throw new Error('ledger_rpc_url_must_be_https');
  let id = 1;
  async function call(method, params) {
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), timeoutMs);
    try { const r = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: id++, method, params }), signal: ctl.signal });
      if (!r.ok) throw new Error('rpc http ' + r.status); const j = await r.json(); if (j.error) throw new Error('rpc ' + String(j.error.message || j.error.code).slice(0, 80)); return j.result; }
    finally { clearTimeout(t); }
  }
  return { signatures: (w, { before, limit = 100 } = {}) => call('getSignaturesForAddress', [w, { limit, commitment: 'finalized', ...(before ? { before } : {}) }]),
    tx: sig => call('getTransaction', [sig, { encoding: 'json', commitment: 'finalized', maxSupportedTransactionVersion: 0 }]) };
}
