/* r175 Stocks: tokenized US stocks and ETFs on Solana (xStocks by Backed), read-only, plus a live price socket.
 * - Discovery (every 12 h): DexScreener search per ticker (public, no key) gives candidate mints; only "Xs…" issuer mints whose symbol is
 *   exactly "<TICKER>x" and whose name ends with "xStock" are kept. ONE Jupiter Tokens API call (server-side key, by mint) then confirms
 *   each is Jupiter-verified; unverified mints are dropped. Known-good mints are seeded so the list survives a failed discovery.
 * - Prices (every 5 s while anyone watches, else on request every 20 s): DexScreener /tokens/v1 by mint, the deepest pool's USD price and 24 h change.
 * - Live: browsers connect to /stocks/live and get a snapshot, then only the stocks whose price changed. Nothing is invented: no live price -> not listed. */
import { TOKENS_BASE, TOKENS_HOST, iconOk } from './jupiter.js';

export const DEX_HOST = 'api.dexscreener.com';
export const STOCKS = Object.freeze([
  ['NVDA', 'equity'], ['AAPL', 'equity'], ['MSFT', 'equity'], ['GOOGL', 'equity'], ['AMZN', 'equity'], ['META', 'equity'], ['TSLA', 'equity'],
  ['AVGO', 'equity'], ['NFLX', 'equity'], ['AMD', 'equity'], ['PLTR', 'equity'], ['COIN', 'equity'], ['MSTR', 'equity'], ['HOOD', 'equity'],
  ['CRCL', 'equity'], ['ORCL', 'equity'], ['CRM', 'equity'], ['INTC', 'equity'], ['JPM', 'equity'], ['V', 'equity'], ['MA', 'equity'],
  ['WMT', 'equity'], ['KO', 'equity'], ['MCD', 'equity'], ['LLY', 'equity'], ['XOM', 'equity'], ['UNH', 'equity'], ['GME', 'equity'],
  ['CSCO', 'equity'], ['IBM', 'equity'], ['BAC', 'equity'],
  /* r775: the rest of the xStocks line-up on Solana */
  ['SPCX', 'equity'], ['CRWD', 'equity'], ['APP', 'equity'], ['MRVL', 'equity'], ['BRK.B', 'equity'], ['GS', 'equity'], ['JNJ', 'equity'],
  ['PG', 'equity'], ['PEP', 'equity'], ['PFE', 'equity'], ['MRK', 'equity'], ['ABBV', 'equity'], ['ABT', 'equity'], ['AZN', 'equity'],
  ['NVO', 'equity'], ['TMO', 'equity'], ['DHR', 'equity'], ['MDT', 'equity'], ['HD', 'equity'], ['HON', 'equity'], ['LIN', 'equity'],
  ['CVX', 'equity'], ['CMCSA', 'equity'], ['ACN', 'equity'], ['PM', 'equity'], ['AMBR', 'equity'], ['DFDV', 'equity'], ['OPEN', 'equity'],
  ['SPY', 'etf'], ['QQQ', 'etf'], ['VTI', 'etf'], ['TQQQ', 'etf'], ['GLD', 'etf'], ['TBLL', 'etf']
]);
/* verified from public sources (Solflare / Coinbase / Phantom pages for the issuer's tokens) */
export const SEED = Object.freeze({ AAPL: 'XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp', GOOGL: 'XsCPL9dNWBMvFtTmwcCA5v3xWPSMEBCszbQdiLLq6aN', SPY: 'XsoCS1TfEyfFhfvj8EtZ528L3CaKBDBRqRapnBbDF2W',
  /* r775: mints confirmed live (Jupiter-verified, priced) on 2026-12-24, so the full list shows right after a restart */
  NVDA: 'Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh', MSFT: 'XspzcW1PRtgf6Wj92HCiZdjzKCyFekVD8P5Ueh3dRMX', AMZN: 'Xs3eBt7uRfJX8QUs4suhyU8p2M6DoUDrJyWBa8LLZsg', META: 'Xsa62P5mvPszXL1krVUnU5ar38bBSVcWAB6fmPCo5Zu', TSLA: 'XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB', AVGO: 'XsgSaSvNSqLTtFuyWPBhK9196Xb9Bbdyjj4fH3cPJGo', NFLX: 'XsEH7wWfJJu2ZT3UCFeVfALnVA6CP5ur7Ee11KmzVpL', AMD: 'XsXcJ6GZ9kVnjqGsjBnktRcuwMBmvKWh8S93RefZ1rF', PLTR: 'XsoBhf2ufR8fTyNSjqfU71DYGaE6Z3SUGAidpzriAA4', COIN: 'Xs7ZdzSHLU9ftNJsii5fCeJhoRWSC32SQGzGQtePxNu', MSTR: 'XsP7xzNPvEHS1m6qfanPUGjNmdnmsLKEoNAnHjdxxyZ', HOOD: 'XsvNBAYkrDRNhA7wPHQfX3ZUXZyZLdnCQDfHZ56bzpg', CRCL: 'XsueG8BtpquVJX9LVLLEGuViXUungE6WmK5YZ3p3bd1', ORCL: 'XsjFwUPiLofddX5cWFHW35GCbXcSu1BCUGfxoQAQjeL', INTC: 'XshPgPdXFRWB8tP1j82rebb2Q9rPgGX37RuqzohmArM', JPM: 'XsMAqkcKsUewDrzVkait4e5u4y8REgtyS7jWgCpLV2C', V: 'XsqgsbXwWogGJsNcVZ3TyVouy2MbTkfCFhCGGGcQZ2p', MA: 'XsApJFV9MAktqnAc6jqzsHVujxkGm9xcSUffaBoYLKC', WMT: 'Xs151QeqTCiuKtinzfRATnUESM2xTU6V9Wy8Vy538ci', KO: 'XsaBXg8dU5cPM6ehmVctMkVqoiRG2ZjMo1cyBJ3AykQ', MCD: 'XsqE9cRRpzxcGKDXj1BJ7Xmg4GRhZoyY1KpmGSxAWT2', LLY: 'Xsnuv4omNoHozR6EEW5mXkw8Nrny5rB3jVfLqi6gKMH', XOM: 'XsaHND8sHyfMfsWPj6kSdd5VwvCayZvjYgKmmcNL5qh', UNH: 'XszvaiXGPwvk2nwb3o9C1CX4K6zH8sez11E6uyup6fe', GME: 'Xsf9mBktVB9BSU5kf4nHxPq5hCBJ2j2ui3ecFGxPRGc', IBM: 'XspwhyYPdWVM8XBHZnpS9hgyag9MKjLRyE3tVfmCbSr', SPCX: 'Xs3oZwbHvqis4NYcf4YKWmEia2eC84wSiVrcYcTqpH8', MRVL: 'XsuxRGDzbLjnJ72v74b7p9VY6N66uYgTCyfwwRjVCJA', 'BRK.B': 'Xs6B6zawENwAbWVi7w92rjazLuAr5Az59qgWKcNb45x', PG: 'XsYdjDjNUygZ7yGKfQaB6TxLh2gC6RRjzLtLAGJrhzV', PEP: 'Xsv99frTRUeornyvCfvhnDesQDWuvns1M852Pez91vF', MRK: 'XsnQnU7AdbRZYe2akqqpibDdXjkieGFfSkbkjX1Sd1X', ABT: 'XsHtf5RpxsQ7jeJ9ivNewouZKJHbPxhPoEy6yYvULr7', NVO: 'XsfAzPzYrYjd4Dpa9BU3cusBsvWfVB9gBcyGC87S57n', HD: 'XszjVtyhowGjSC5odCqBpW1CtXXwXjYokymrk7fGKD3', CVX: 'XsNNMt7WTNA2sV3jrb1NNfNgapxRF5i4i6GcnTRRHts', CMCSA: 'XsvKCaNsxg2GN8jjUmq71qukMJr7Q1c5R2Mk9P8kcS8', DFDV: 'Xs2yquAgsHByNzx68WJC55WHjHBvG9JsMB7CWjTLyPy', QQQ: 'Xs8S1uUs1zvS2p7iwtsG3b6fkhpvmwz4GYU3gWAmWHZ', TQQQ: 'XsjQP3iMAaQ3kQScQKthQpx9ALRbjKAjQtHg6TFomoc', GLD: 'Xsv9hRk1z5ystj9MhnA7Lq4vjSsLwzL2nxrwmwtD3re' });
const XS = /^Xs[1-9A-HJ-NP-Za-km-z]{30,42}$/;
const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null));
const clean = v => typeof v === 'string' ? v.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 60) : '';

/* DexScreener search result -> best Xs mint for that ticker (or null) */
export function pickFromSearch(json, ticker) {
  const sym = (ticker + 'x').toLowerCase(); let best = null;
  for (const p of (json && Array.isArray(json.pairs) ? json.pairs : [])) {
    if (!p || p.chainId !== 'solana') continue;
    for (const t of [p.baseToken, p.quoteToken]) {
      if (!t || !XS.test(t.address || '') || String(t.symbol || '').toLowerCase() !== sym || !/xStock$/i.test(String(t.name || '').trim())) continue;
      const liq = num(p.liquidity && p.liquidity.usd) || 0;
      if (!best || liq > best.liq) best = { mint: t.address, name: clean(t.name).replace(/\s*xStock$/i, ''), liq };
    }
  }
  return best;
}
/* DexScreener /tokens/v1 result -> mint -> {price, chg24, icon} from the deepest pool where the mint is the base token */
export function pricesFrom(arr) {
  const out = new Map();
  for (const p of (Array.isArray(arr) ? arr : [])) {
    const m = p && p.baseToken && p.baseToken.address; if (!p || p.chainId !== 'solana' || !XS.test(m || '')) continue;
    const price = num(p.priceUsd), liq = num(p.liquidity && p.liquidity.usd) || 0; if (!(price > 0)) continue;
    const o = out.get(m); if (o && o.liq >= liq) continue;
    const ch0 = p.priceChange ? num(p.priceChange.h24) : null, ch = ch0 != null && Math.abs(ch0) <= 60 ? ch0 : null,   /* r775: a stock never moves 60%+ in a day; a figure like +58,652% comes from a broken pool and is not shown */ img = p.info && p.info.imageUrl;
    out.set(m, { price, chg24: ch, icon: iconOk(img) ? img : null, liq, vol24: p.volume ? num(p.volume.h24) : null });
  }
  return out;
}

export function createStocks({ fetchImpl = globalThis.fetch, jupBase = TOKENS_BASE, keyHeader = '', key = '', now = Date.now, setTimeoutImpl = setTimeout, clearTimeoutImpl = clearTimeout,
  setIntervalImpl = setInterval, clearIntervalImpl = clearInterval, log = () => {}, discoverMs = 12 * 3600e3, priceMs = 20000, livePriceMs = 5000, timeoutMs = 8000 } = {}) {
  const ju = new URL(jupBase); if (ju.protocol !== 'https:' || ju.hostname !== TOKENS_HOST) throw new Error('tokens_base_not_allowed');
  const kind = new Map(STOCKS), order = new Map(STOCKS.map(([t], i) => [t, i]));
  let mints = new Map(Object.entries(SEED).map(([t, m]) => [t, { mint: m, name: '' }]));   /* ticker -> {mint,name} (verified) */
  let icons = new Map(), names = new Map(), px = new Map(), pxAt = 0, discAt = 0, discNext = 0, discBusy = null, pxBusy = null, err = null;
  async function getJson(url, headers = {}) {
    const u = new URL(url); if (u.protocol !== 'https:' || (u.hostname !== DEX_HOST && u.hostname !== TOKENS_HOST)) throw new Error('host_not_allowed');
    const ac = new AbortController(); let timer; const dl = new Promise((_, rej) => { timer = setTimeoutImpl(() => { ac.abort(); rej(new Error('deadline')); }, timeoutMs); }); dl.catch(() => {});
    try {
      const r = await Promise.race([fetchImpl(u.href, { method: 'GET', headers: { accept: 'application/json', ...headers }, signal: ac.signal, redirect: 'error', credentials: 'omit', cache: 'no-store' }), dl]);
      if (!r || !r.ok) throw Object.assign(new Error('http_' + (r && r.status)), { status: r && r.status });
      const t = await Promise.race([r.text(), dl]); if (t.length > 2e6) throw new Error('body_too_large'); return JSON.parse(t);
    } finally { clearTimeoutImpl(timer); }
  }
  const sleep = ms => new Promise(r => setTimeoutImpl(r, ms));
  async function discover() {
    const cand = new Map();
    for (const [t] of STOCKS) {
      for (let a = 0; a < 3; a++) {   /* r775: a rate-limited search is retried instead of silently dropping that stock */
        try { const b = pickFromSearch(await getJson('https://' + DEX_HOST + '/latest/dex/search?q=' + encodeURIComponent(t + 'x')), t); if (b) cand.set(t, b); break; } catch (e) { if (e && e.status === 429) { await sleep(5000 * (a + 1)); continue; } break; }
      }
      await sleep(250);
    }
    const headers = keyHeader && key ? { [keyHeader]: key } : {};
    /* r775: stocks DexScreener's search cannot find are looked up by symbol in Jupiter's token search (exact "<TICKER>x", "Xs…" issuer mint, verified) */
    for (const [t] of STOCKS) {
      if (cand.has(t)) continue;
      for (let a = 0; a < 3; a++) {
        try { const arr = await getJson(ju.href.replace(/\/$/, '') + '/search?query=' + encodeURIComponent(t + 'x'), headers); const sym = (t + 'x').toLowerCase();
          const hit = (Array.isArray(arr) ? arr : []).find(x => x && XS.test(x.id || '') && String(x.symbol || '').toLowerCase() === sym && x.isVerified === true);
          if (hit) cand.set(t, { mint: hit.id, name: clean(String(hit.name || '')).replace(/\s*xStock$/i, ''), liq: 0 }); break; }
        catch (e) { if (e && e.status === 429) { await sleep(4000 * (a + 1)); continue; } break; }
      }
      await sleep(300);
    }
    if (!cand.size) throw new Error('no_candidates');
    const ms = [...new Set([...cand.values()].map(c => c.mint))];
    /* r182: the Jupiter key is shared with token pictures, so a 429 here is common right after a restart: retry a few times before giving up */
    let arr = null;
    for (let j = 0; j < ms.length; j += 30) { const part = ms.slice(j, j + 30); let got = null;   /* r775: verified in groups of 30 (the list is now ~65) */
      for (let i = 0; i < 4 && got == null; i++) { try { got = await getJson(ju.href.replace(/\/$/, '') + '/search?query=' + encodeURIComponent(part.join(',')), headers); } catch (e) { if (i === 3 || !(e && e.status === 429)) throw e; await sleep(4000 * (i + 1)); } }
      arr = (arr || []).concat(Array.isArray(got) ? got : []); }
    const vs = (Array.isArray(arr) ? arr : []).filter(x => x && x.isVerified === true && typeof x.id === 'string'), ok = new Set(vs.map(x => x.id));
    for (const x of vs) if (iconOk(x.icon)) icons.set(x.id, x.icon);
    const next = new Map([...mints].filter(([t, v]) => SEED[t] === v.mint));
    for (const [t, c] of cand) if (ok.has(c.mint) || SEED[t] === c.mint) next.set(t, { mint: c.mint, name: c.name });
    for (const [t, v] of mints) if (!cand.has(t) && !next.has(t)) next.set(t, v);   /* r775: a stock this round could not look up keeps its earlier verified mint */
    const dropped = [...cand].filter(([t, c]) => !next.has(t) || next.get(t).mint !== c.mint).map(([t]) => t);
    if (dropped.length) log('stocks_unverified', dropped.join(','));
    mints = next; discAt = now(); log('stocks_discovered', mints.size);
  }
  function kickDiscover() {
    if (discBusy || now() < discNext || (discAt && now() - discAt < discoverMs)) return discBusy;
    discBusy = discover().catch(e => { err = e && e.message; discNext = now() + (e && e.status === 429 ? 2 * 60e3 : 3 * 60e3); log('stocks_discover_failed', err); })
      .finally(() => { discBusy = null; });
    return discBusy;
  }
  async function refreshPrices() {
    const ms = [...mints.values()].map(v => v.mint); const next = new Map();
    for (let i = 0; i < ms.length; i += 30) { const part = pricesFrom(await getJson('https://' + DEX_HOST + '/tokens/v1/solana/' + ms.slice(i, i + 30).join(','))); part.forEach((v, k) => next.set(k, v)); }
    if (!next.size) throw new Error('no_prices');
    const changed = [];
    for (const [m, v] of next) { const o = px.get(m); if (!o || o.price !== v.price || o.chg24 !== v.chg24) changed.push(m); }
    px = next; pxAt = now(); err = null; return changed;
  }
  function kickPrices() { if (!pxBusy) pxBusy = refreshPrices().catch(e => { err = e && e.message; log('stocks_prices_failed', err); return []; }).finally(() => { pxBusy = null; }); return pxBusy; }
  function rowOf(t, v) { const p = px.get(v.mint); if (!p) return null;
    return { mint: v.mint, ticker: t, symbol: t + 'x', name: v.name || names.get(t) || t, kind: kind.get(t) || 'equity', icon: icons.get(v.mint) || p.icon, price: p.price, chg24: p.chg24, vol24: p.vol24 }; }
  function list() { return [...mints].map(([t, v]) => rowOf(t, v)).filter(Boolean).sort((a, b) => order.get(a.ticker) - order.get(b.ticker)); }
  async function get() {
    kickDiscover();
    if (!px.size) { if (discBusy && mints.size <= Object.keys(SEED).length) await Promise.race([discBusy, sleep(6000)]); await kickPrices(); }
    else if (now() - pxAt >= priceMs) kickPrices();
    const l = list(); if (!l.length) return { ok: false, error: 'unavailable' };
    return { ok: true, at: Math.floor(pxAt / 1000), stale: now() - pxAt > 120000, stocks: l };
  }
  /* ---- live socket ---- */
  const clients = new Set(); let loop = null;
  function startLoop() { if (loop) return; loop = setIntervalImpl(async () => {
    if (!clients.size) { clearIntervalImpl(loop); loop = null; return; }
    kickDiscover(); const ch = await kickPrices(); if (!ch.length) return;
    const by = new Map(list().map(r => [r.mint, r])), msg = JSON.stringify({ type: 'px', at: Math.floor(pxAt / 1000), rows: ch.map(m => by.get(m)).filter(Boolean).map(r => ({ mint: r.mint, price: r.price, chg24: r.chg24 })) });
    for (const ws of clients) { if (ws.readyState === 1 && (ws.bufferedAmount || 0) < 256 * 1024) { try { ws.send(msg); } catch {} } }
  }, livePriceMs); }
  function attach(ws) {
    clients.add(ws); startLoop();
    ws.on('message', () => {}); ws.on('close', () => clients.delete(ws)); ws.on('error', () => clients.delete(ws));
    get().then(r => { if (ws.readyState === 1) try { ws.send(JSON.stringify(r.ok ? { type: 'snap', at: r.at, stocks: r.stocks } : { type: 'err' })); } catch {} });
  }
  function stop() { if (loop) clearIntervalImpl(loop); loop = null; for (const ws of clients) { try { ws.close(); } catch {} } clients.clear(); }
  /* r180: the verified xStock picture for a ticker (used as the logo of the same company's perps market); starts discovery if needed */
  function iconFor(ticker) { kickDiscover(); const v = mints.get(String(ticker || '').toUpperCase()); if (!v) return null; const p = px.get(v.mint); return icons.get(v.mint) || (p && p.icon) || null; }
  return Object.freeze({ get, attach, stop, iconFor, _list: list, _discover: discover, stats: () => ({ clients: clients.size, mints: mints.size, prices: px.size, err }) });
}
