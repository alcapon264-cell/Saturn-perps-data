/* Per-wallet profit/loss for one token, read from the chain (read-only RPC, server-side URL only). For each wallet we find its token
 * account(s) for the mint, read the most recent transactions that touched it and total, in SOL: what the wallet paid when its token
 * balance went up while its SOL went down (a buy) and what it received when the balance went down while SOL went up (a sell).
 * The browser applies the live price. Honest limits: only the newest MAX_SIGS transactions are read (partial=true when there were
 * more), and token moves with no matching SOL move (transfers, other-token swaps) are counted in `xfer` and make exact=false (partial=true means older history was not read, so the totals are approximate).
 * Results are cached per mint+wallet; nothing is guessed or filled in. */
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export function createTokPnl({ rpc, api = null, now = Date.now, maxSigs = 40, ttlMs = 30 * 60 * 1000, conc = 8, workers = 12, snapMs = 120000, snapPages = 3, log = () => {} } = {}) {
  const cache = new Map(), inflight = new Map();
  /* Indexed profit data (Solana Tracker token-traders, one call = up to 200 holders). api = { key, fetchImpl, base }. The key stays server-side.
   * A snapshot per mint is kept for snapMs; holders missing from a complete snapshot have no buys on record (none:true). If the API fails or
   * rate-limits, the chain-reading path below takes over for a while. */
  const snaps = new Map(), snapJobs = new Map(); let apiDownUntil = 0;
  const num = x => { const n = Number(x); return Number.isFinite(n) ? n : 0; };
  async function loadSnap(mint) {
    const map = new Map(); let cursor = '', complete = false;
    for (let pg = 0; pg < snapPages; pg++) {
      const u = (api.base || 'https://data.solanatracker.io') + '/v2/pnl/tokens/' + mint + '/traders?sort=holding&direction=desc&limit=200&excludeZeroBuys=false&excludeArbitrage=false' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
      const r = await api.fetchImpl(u, { headers: { 'x-api-key': api.key, accept: 'application/json' } });
      if (!r || !r.ok) { let b = ''; try { b = String(await r.text()).slice(0, 160).replace(/\s+/g, ' '); } catch {} const e = new Error('api ' + (r && r.status) + ' ' + b); e.status = r && r.status; throw e; }
      const j = await r.json();
      for (const t of (j && j.traders) || []) {
        if (!t || !B58.test(String(t.wallet || ''))) continue;
        const pt = t.pnl && t.pnl.token, cur = t.current || t.position || {};
        const cost = num(t.buyUsd) || num(t.invested), sell = num(t.sellUsd) || num(t.proceeds);
        const total = pt && pt.total != null ? num(pt.total) : sell + num(cur.value) - cost;
        map.set(t.wallet, cost > 0 ? { w: t.wallet, ok: true, api: true, costUsd: cost, pnlUsd: total, exact: true, partial: false } : { w: t.wallet, ok: true, api: true, none: true, exact: true, partial: false });
      }
      const pgn = (j && j.pagination) || {}; cursor = pgn.nextCursor || '';
      if (!pgn.hasMore || !cursor) { complete = true; break; }
    }
    return { t: now(), map, complete };
  }
  function snapFor(mint) {
    const c = snaps.get(mint); if (c && now() - c.t < snapMs) return c;
    if (!snapJobs.has(mint)) snapJobs.set(mint, loadSnap(mint).then(v => { snaps.set(mint, v); if (snaps.size > 60) snaps.delete(snaps.keys().next().value); }, e => { apiDownUntil = now() + (e && e.status === 429 ? 60000 : 20000); try { log('tok pnl api failed:', e && e.message); } catch {} }).finally(() => snapJobs.delete(mint)));
    return null;
  }
  const big = x => { try { return BigInt(x); } catch { return 0n; } };
  async function oneWallet(mint, w) {
    const ta = await rpc.raw('getTokenAccountsByOwner', [w, { mint }, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
    const accts = ((ta && ta.value) || []).map(v => v.pubkey).slice(0, 3);
    let bal = 0n; for (const v of (ta && ta.value) || []) { const a = v.account && v.account.data && v.account.data.parsed && v.account.data.parsed.info && v.account.data.parsed.info.tokenAmount; if (a) bal += big(a.amount); }
    if (!accts.length) return { w, ok: true, bal: '0', buySol: 0, sellSol: 0, buys: 0, sells: 0, xfer: 0, partial: false, exact: true, empty: true };
    const seen = new Set(); let sigs = [], partial = false;
    const sr = await Promise.all(accts.map(a => rpc.signatures(a, { limit: maxSigs })));   /* all of the holder's token accounts at once */
    for (const r of sr) { for (const s of r || []) { if (!s.err && !seen.has(s.signature)) { seen.add(s.signature); sigs.push(s); } } if ((r || []).length >= maxSigs) partial = true; }
    sigs.sort((x, y) => (y.blockTime || 0) - (x.blockTime || 0)); if (sigs.length > maxSigs) { sigs = sigs.slice(0, maxSigs); partial = true; }
    let buySol = 0, sellSol = 0, buys = 0, sells = 0, xfer = 0;
    const parse = (tx) => {
      if (!tx || !tx.meta || tx.meta.err) return;
      const m = tx.transaction.message, keys = (m.accountKeys || []).concat((tx.meta.loadedAddresses && [...(tx.meta.loadedAddresses.writable || []), ...(tx.meta.loadedAddresses.readonly || [])]) || []);
      const idx = keys.findIndex(k => (typeof k === 'string' ? k : k.pubkey) === w); if (idx < 0) return;
      const sum = arr => (arr || []).filter(b => b.mint === mint && b.owner === w).reduce((a, b) => a + big(b.uiTokenAmount && b.uiTokenAmount.amount), 0n);
      const dTok = sum(tx.meta.postTokenBalances) - sum(tx.meta.preTokenBalances); if (dTok === 0n) return;
      const WS = 'So11111111111111111111111111111111111111112', wsum = arr => (arr || []).filter(b => b.mint === WS && b.owner === w).reduce((a, b) => a + big(b.uiTokenAmount && b.uiTokenAmount.amount), 0n);
      const fee = idx === 0 ? Number(tx.meta.fee || 0) : 0, dSol = (Number((tx.meta.postBalances || [])[idx] || 0) - Number((tx.meta.preBalances || [])[idx] || 0) + fee) / 1e9 + Number(wsum(tx.meta.postTokenBalances) - wsum(tx.meta.preTokenBalances)) / 1e9;
      if (dTok > 0n && dSol < -0.0005) { buySol += -dSol; buys++; } else if (dTok < 0n && dSol > 0.0005) { sellSol += dSol; sells++; } else xfer++;
    };
    for (let i = 0; i < sigs.length; i += 15) {
      const got = await Promise.all(sigs.slice(i, i + 15).map(s => rpc.tx(s.signature).catch(() => { partial = true; return null; })));
      got.forEach(parse);
    }
    return { w, ok: true, bal: bal.toString(), buySol: +buySol.toFixed(6), sellSol: +sellSol.toFixed(6), buys, sells, xfer, partial, exact: xfer === 0 };
  }
  async function get(mint, w) {
    const k = mint + '|' + w, c = cache.get(k); if (c && now() - c.t < ttlMs) return c.v;
    if (inflight.has(k)) return inflight.get(k);
    const p = oneWallet(mint, w).then(v => { cache.set(k, { t: now(), v }); if (cache.size > 4000) cache.delete(cache.keys().next().value); return v; }, () => ({ w, ok: false })).finally(() => inflight.delete(k));
    inflight.set(k, p); return p;
  }
  async function compute(mint, wallets) {
    if (!B58.test(String(mint || ''))) return { error: 'bad_mint' };
    const ws = [...new Set((wallets || []).filter(w => B58.test(w)))].slice(0, 8), out = [];
    for (let i = 0; i < ws.length; i += conc) out.push(...await Promise.all(ws.slice(i, i + conc).map(w => get(mint, w))));
    return { mint, wallets: out };
  }
  /* Non-blocking mode: the browser asks for many wallets at once, gets back what is already known right away plus a `pending` list, and asks
   * again a moment later. The server works through the wallets in the background (newest request first, `workers` at a time). */
  const q = []; let running = 0;
  function pump() {
    while (running < workers && q.length) {
      const j = q.shift(); running++;
      get(j.m, j.w).catch(() => null).finally(() => { running--; j.done = true; pump(); });
    }
  }
  function request(mint, wallets) {
    if (!B58.test(String(mint || ''))) return { error: 'bad_mint' };
    const ws = [...new Set((wallets || []).filter(w => B58.test(w)))].slice(0, 60), ready = [], pending = [], fresh = [];
    const useApi = !!(api && api.key && now() >= apiDownUntil), snap = useApi ? snapFor(mint) : null;
    if (useApi && !snap && snapJobs.has(mint)) return { mint, wallets: [], pending: ws };
    const snapNow = useApi ? (snaps.get(mint) || null) : null;
    for (const w of ws) {
      if (snapNow && now() - snapNow.t < snapMs) { const a = snapNow.map.get(w); if (a) { ready.push(a); continue; } if (snapNow.complete) { ready.push({ w, ok: true, api: true, none: true, exact: true, partial: false }); continue; } }
      const c = cache.get(mint + '|' + w);
      if (c && now() - c.t < ttlMs) { ready.push(c.v); continue; }
      pending.push(w);
      const at = q.findIndex(j => j.m === mint && j.w === w);
      if (at >= 0) q.splice(at, 1);
      if (!inflight.has(mint + '|' + w)) fresh.push({ m: mint, w });
    }
    q.unshift(...fresh); if (q.length > 900) q.length = 900; pump();
    return { mint, wallets: ready, pending };
  }
  return { compute, request };
}
