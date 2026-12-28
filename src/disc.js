/* r704 Discover extras for the token tabs:
 *  - Graduated: Pump.fun tokens that just moved to PumpSwap. Seen live on the stream (tok-live) and, so the list is full after a restart,
 *    the newest PumpSwap pools from GeckoTerminal's new-pools list (pool created = graduation time).
 *  - Most holders: holder counts (GeckoTerminal token info) for tokens that are trending, hot or just graduated, most holders first.
 * Read-only public data, small request budget (GeckoTerminal allows ~30 requests a minute; this uses at most ~12). */
const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SKIP = new Set(['So11111111111111111111111111111111111111112', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB']);
const GT = 'https://api.geckoterminal.com/api/v2';
export function createDisc({ fetchImpl, now = Date.now, log = () => {}, hot = () => [], gradLive = () => [], setIntervalImpl = setInterval, perMin = 15 } = {}) {
  const gtGrad = new Map();      /* mint -> {mint, gradAt, name, symbol, mcUsd, chg, priceUsd} */
  const hold = new Map();        /* mint -> {n, at, name, symbol} */
  const trend = new Map();       /* mint -> seen at */
  let busy = false, tick = 0;
  async function get(path) {
    const ac = new AbortController(), tm = setTimeout(() => ac.abort(), 8000);
    try { const r = await fetchImpl(GT + path, { headers: { accept: 'application/json' }, signal: ac.signal }); if (!r.ok) throw new Error('http_' + r.status); return await r.json(); }
    finally { clearTimeout(tm); }
  }
  const num = v => { const n = Number(v); return Number.isFinite(n) ? n : null; };
  const base = p => String(p && p.relationships && p.relationships.base_token && p.relationships.base_token.data && p.relationships.base_token.data.id || '').replace(/^solana_/, '');
  const dex = p => String(p && p.relationships && p.relationships.dex && p.relationships.dex.data && p.relationships.dex.data.id || '');
  async function pollPools() {
    for (let pg = 1; pg <= 3; pg++) {
      const j = await get('/networks/solana/new_pools?page=' + pg);
      for (const p of (j && j.data) || []) { const m = base(p), a = p.attributes || {}; if (!MINT.test(m) || SKIP.has(m)) continue;
        if (dex(p) === 'pumpswap') { const at = Date.parse(a.pool_created_at) || now(); if (!gtGrad.has(m)) gtGrad.set(m, { mint: m, gradAt: at, name: null, symbol: String(a.name || '').split(' / ')[0] || null,
          mcUsd: num(a.market_cap_usd) || num(a.fdv_usd), priceUsd: num(a.base_token_price_usd), chg: num(a.price_change_percentage && a.price_change_percentage.h1), curve: 100 }); } }
    }
    for (let pg = 1; pg <= 2; pg++) {
      const j = await get('/networks/solana/trending_pools?page=' + pg);
      for (const p of (j && j.data) || []) { const m = base(p); if (MINT.test(m) && !SKIP.has(m)) trend.set(m, now()); }
    }
    const t = now(); for (const [k, v] of gtGrad) if (t - v.gradAt > 24 * 3600e3) gtGrad.delete(k);
    for (const [k, at] of trend) if (t - at > 3 * 3600e3) trend.delete(k);
    while (gtGrad.size > 400) gtGrad.delete(gtGrad.keys().next().value);
  }
  function candidates() {
    const s = new Set();
    for (const m of trend.keys()) s.add(m);
    try { for (const x of hot()) s.add(x.mint); } catch {}
    for (const x of grad([]).slice(0, 80)) s.add(x.mint);
    return [...s].filter(m => MINT.test(m) && !SKIP.has(m));
  }
  async function pollHolders(budget) {
    const t = now(), c = candidates().map(m => ({ m, h: hold.get(m) })).filter(x => !x.h || t - x.h.at > 30 * 60000)
      .sort((a, b) => (a.h ? a.h.at : 0) - (b.h ? b.h.at : 0)).slice(0, budget);
    for (const { m } of c) {
      try { const j = await get('/networks/solana/tokens/' + m + '/info'), a = (j && j.data && j.data.attributes) || {}, n = num(a.holders && a.holders.count);
        hold.set(m, { n, at: now(), name: a.name || null, symbol: a.symbol || null, image: a.image_url && a.image_url !== 'missing.png' ? a.image_url : null }); }
      catch (e) { hold.set(m, { n: (hold.get(m) || {}).n ?? null, at: now() - 20 * 60000 }); if (/429/.test(String(e && e.message))) break; }
    }
    if (hold.size > 3000) { const old = [...hold].sort((a, b) => a[1].at - b[1].at).slice(0, hold.size - 3000); for (const [k] of old) hold.delete(k); }
  }
  async function run() { if (busy) return; busy = true;
    try { if (tick++ % 2 === 0) await pollPools(); await pollHolders(perMin - 3); } catch (e) { log('disc: ' + String(e && e.message || e).slice(0, 80)); } finally { busy = false; } }
  function grad(live) {
    const out = new Map();
    for (const x of gtGrad.values()) out.set(x.mint, x);
    for (const x of live || gradLive()) out.set(x.mint, { ...(out.get(x.mint) || {}), ...x });
    const t = now(); return [...out.values()].filter(x => t - x.gradAt < 24 * 3600e3).sort((a, b) => b.gradAt - a.gradAt).slice(0, 300);
  }
  function holders() {
    const live = new Set(candidates());
    return [...hold].filter(([m, h]) => live.has(m) && h.n > 0).map(([mint, h]) => ({ mint, holders: h.n, name: h.name, symbol: h.symbol, image: h.image || null }))
      .sort((a, b) => b.holders - a.holders).slice(0, 250);
  }
  return Object.freeze({ start() { const id = setIntervalImpl(run, 60000); if (id && id.unref) id.unref(); setTimeout(run, 5000).unref?.(); }, run, grad, holders, _gtGrad: gtGrad, _hold: hold, _trend: trend });
}
