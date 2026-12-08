/* r310 Champions leaderboards. Real data only; nothing is invented.
 *  - traders : realized profit per wallet from the stored trading ledger (src/ledger.js, FIFO). Only sales whose purchase cost is recorded count as profit.
 *  - streaks : consecutive UTC days with a wallet-signed check-in (champ_checkins). A streak counts from the first signed check-in.
 *  - creators: not served yet (501) until launches can be verified server-side.
 * Windows are rolling (24h / 7d / 30d / all); results are cached for 60 s. */
import { buildPositions } from './ledger.js';
import { verifyEd25519, b58decode } from './solana.js';

const ADDR = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const DAY = 86400000, WIN = { '24h': DAY, '7d': 7 * DAY, '30d': 30 * DAY, all: 0 };
export const dayOf = ms => new Date(ms).toISOString().slice(0, 10);
export const checkinMessage = (wallet, day) => `Saturn check-in\nwallet: ${wallet}\nday: ${day}`;
export function streakOf(days, today) {                 /* days: Set of 'YYYY-MM-DD'; the streak is alive if it reaches today or yesterday */
  const shift = (d, n) => dayOf(Date.parse(d + 'T00:00:00Z') + n * DAY);
  let d = days.has(today) ? today : days.has(shift(today, -1)) ? shift(today, -1) : null; if (!d) return 0;
  let n = 0; while (days.has(d)) { n++; d = shift(d, -1); } return n;
}
export function rankTraders(positionsByWallet, sinceSec, solUsd) {
  const rows = [];
  for (const [wallet, pos] of positionsByWallet) {
    let sol = 0, wins = 0, n = 0;
    for (const p of pos) { if (p.status !== 'closed' || !p.closedAt || p.closedAt < sinceSec || !(p.realizedCostBasis > 0)) continue; sol += p.realized; n++; if (p.realized > 0) wins++; }
    if (n) rows.push({ wallet, value: +(sol * solUsd).toFixed(2), winRate: Math.round(wins / n * 100), trades: n });
  }
  rows.sort((a, b) => b.value - a.value || b.trades - a.trades);
  rows.forEach((r, i) => { r.rank = i + 1; });
  return rows;
}

export function createChampions({ db, ledgerStore, solUsd, now = Date.now, log = () => {}, api: ext = null, marketTraders = false, rpc = null }) {
  let lastPx = 0; const cache = new Map();
  const busy = new Set(); const good = new Map(); /* last good answer per list: served when a refresh fails (rate limit, outage) so the page never goes blank */
  async function cached(key, fn) {
    const c = cache.get(key); if (c && now() - c.at < 60000) return c.v;
    const g0 = good.get(key);
    if (g0 && now() - g0.at < 86400000) { /* stale-while-revalidate: answer at once with the last good list, refresh behind it */
      if (!busy.has(key)) { busy.add(key); fn().then(v => { if (v && !v.error) { good.set(key, { at: now(), v }); cache.set(key, { at: now(), v }); } }).catch(() => {}).finally(() => busy.delete(key)); }
      cache.set(key, { at: now() - 30000, v: g0.v }); return g0.v;
    }
    let v; try { v = await fn(); } catch (e) { const g = good.get(key); if (g && now() - g.at < 86400000) { cache.set(key, { at: now() - 40000, v: g.v }); return g.v; } throw e; }
    if (v && !v.error) good.set(key, { at: now(), v }); else { const g = good.get(key); if (g && now() - g.at < 86400000) v = g.v; }
    cache.set(key, { at: now(), v }); if (cache.size > 40) cache.delete(cache.keys().next().value); return v;
  }
  async function traders(period) {
    let px = solUsd(); if (px > 0) lastPx = px; else { px = lastPx; if (!(px > 0)) { try { const r = await fetch('https://api.coinbase.com/v2/prices/SOL-USD/spot', { signal: AbortSignal.timeout(5000) }); const j = await r.json(); const v = Number(j && j.data && j.data.amount); if (v > 0) { px = lastPx = v; } } catch {} } } if (!(px > 0)) { log('champions: SOL price unavailable'); return { error: 'price_unavailable' }; }
    const w = await db.query("SELECT s.wallet FROM saturn_traders s WHERE EXISTS (SELECT 1 FROM ledger_events e WHERE e.wallet = s.wallet AND e.chain = 'sol') LIMIT 500");
    const byW = new Map();
    const one = async r => { try { const evs = await ledgerStore.events(r.wallet); byW.set(r.wallet, buildPositions(evs, { own: [r.wallet] })); } catch (e) { log('champions: ledger read failed', String(e && e.message || e).slice(0, 80)); } };
    let qi = 0; await Promise.all(Array.from({ length: 8 }, async () => { while (qi < w.rows.length) await one(w.rows[qi++]); }));
    const since = WIN[period] ? Math.floor((now() - WIN[period]) / 1000) : 0;
    return { rows: rankTraders(byW, since, px) };
  }
  /* Market-wide traders: Solana Tracker PnL leaderboard (realized profit over 1 / 7 / 30 / 90 days), profitable wallets only. Saturn users keep their Saturn
   * name in the app (the browser looks them up); `saturn` marks wallets that also appear in Saturn's own ledger. Cached 5 min; the ledger ranking is the fallback. */
  const MAX_PROFIT = 5e6; /* a realized profit above $5M is treated as bad data (bots, rugged-token pricing) and left off */
  const DAYS = { '24h': 1, '7d': 7, '30d': 30, all: 90 };
  async function market(period) {
    const u = (ext.base || 'https://data.solanatracker.io') + '/v2/pnl/leaderboard/top?days=' + DAYS[period] + '&sort=realized&direction=desc&limit=200&minTrades=3&minDays=1&minInvested=1';
    let r; for (let a = 0; a < 4; a++) { r = await ext.fetchImpl(u, { headers: { 'x-api-key': ext.key, accept: 'application/json' } }); if (!r || r.status !== 429) break; await new Promise(z => setTimeout(z, 1500 * (a + 1))); }
    if (!r || !r.ok) { let b = ''; try { b = String(await r.text()).slice(0, 140).replace(/\s+/g, ' '); } catch {} throw new Error('leaderboard ' + (r && r.status) + ' ' + b); }
    const j = await r.json(), list = (j && j.traders) || [];
    if (list[0]) { try { log('champions api sample keys:', Object.keys(list[0]).join(',').slice(0, 200), '| tokens:', JSON.stringify(list[0].tokens).slice(0, 120), '| counts:', JSON.stringify(list[0].counts).slice(0, 120)); } catch {} }
    const rows = [];
    for (const t of list) {
      const w = t && t.wallet; if (!ADDR.test(String(w || ''))) continue;
      const v = Number((t.period && t.period.realized) != null ? t.period.realized : (t.ending && t.ending.pnl && t.ending.pnl.realized)); if (!(v > 0) || v > MAX_PROFIT) continue;
      const wr = Number(t.winRate != null ? t.winRate : (t.period && t.period.days && t.period.days.winRate)), id = t.identity || {};
      const row = { wallet: w, value: +v.toFixed(2), trades: Number(t.counts && t.counts.trades) || undefined };
      { const tk = t.tokens, nums = o => o && typeof o === 'object' ? Object.values(o).map(Number).filter(Number.isFinite) : [], tc = Array.isArray(tk) ? tk.length : (typeof tk === 'number' ? tk : (tk && typeof tk === 'object' ? Number(tk.total != null ? tk.total : (tk.count != null ? tk.count : (tk.traded != null ? tk.traded : Math.max(0, ...nums(tk))))) : Number(t.counts && (t.counts.tokens != null ? t.counts.tokens : t.counts.tokensTraded)))); if (Number.isFinite(tc) && tc > 0) row.tokenCount = Math.round(tc); }
      { const un = Number(t.ending && t.ending.pnl && t.ending.pnl.unrealized); if (Number.isFinite(un)) row.unreal = +un.toFixed(2); }
      if (Number.isFinite(wr)) row.winRate = Math.round(wr <= 1 ? wr * 100 : wr);
      if (id.name) row.name = String(id.name).slice(0, 40);
      if (id.twitter) row.handle = String(id.twitter).replace(/^@/, '').slice(0, 30);
      if (typeof id.avatar === 'string' && /^https:\/\//.test(id.avatar)) row.avatar = id.avatar;
      rows.push(row);
    }
    rows.sort((a, b) => b.value - a.value); rows.forEach((x, i) => { x.rank = i + 1; });
    return { rows };
  }
  /* Small token icons for the top 20 only: each trader's three most profitable positions (wallet positions endpoint). Filled in the background, kept 15 min. */
  const tokC = new Map(), tokJ = new Set();
  async function loadTokens(w) {
    const r = await ext.fetchImpl((ext.base || 'https://data.solanatracker.io') + '/v2/pnl/wallets/' + w + '/positions?sort=realized&direction=desc&limit=3', { headers: { 'x-api-key': ext.key, accept: 'application/json' } });
    if (!r || !r.ok) throw new Error('positions ' + (r && r.status));
    const j = await r.json(), list = (j && (j.positions || j.tokens || j.data)) || (Array.isArray(j) ? j : []);
    if (list[0]) { try { log('champions positions sample keys:', Object.keys(list[0]).join(',').slice(0, 160), '| meta:', Object.keys(list[0].meta || {}).join(',').slice(0, 120)); } catch {} }
    const out = []; const tot = Number(j && (j.total != null ? j.total : (j.count != null ? j.count : (j.pagination && j.pagination.total != null ? j.pagination.total : (j.meta && j.meta.total))))); if (Number.isFinite(tot) && tot > 0) out.total = Math.round(tot);
    for (const x of list) {
      const m = x.meta || {}, mint = x.token && typeof x.token === 'object' ? (x.token.mint || x.token.address) : x.token;
      if (!ADDR.test(String(mint || ''))) continue;
      const img = m.image || m.logo || (x.token && x.token.image) || '';
      out.push({ mint, symbol: String(m.symbol || (x.token && x.token.symbol) || '').slice(0, 12), image: /^https:\/\//.test(String(img)) ? String(img) : '' });
    }
    return out;
  }
  /* One at a time (the plan allows about 3 requests a second), 429 retried after a pause; top 20 only, kept 24 h to save credits. */
  const TOK_TTL = 7 * 86400000; const tokQ = []; let tokRun = false;
  let tokW = 0;
  async function tokWorker() {
    tokW++;
    try {
      while (tokQ.length) {
        const w = tokQ.shift(); let ok = false;
        for (let a = 0; a < 3 && !ok; a++) {
          try { const list = await loadTokens(w); tokC.set(w, { t: now(), list, total: list.total }); ok = true; }
          catch (e) { if (!/429/.test(String(e && e.message))) { tokC.set(w, { t: now() - TOK_TTL + 600000, list: [] }); break; } await new Promise(r => setTimeout(r, 1200 * (a + 1))); }
        }
        tokJ.delete(w);
        await new Promise(r => setTimeout(r, 1000));
      }
    } finally { tokW--; }
  }
  function tokPump() { while (tokW < 2 && tokQ.length > tokW) tokWorker().catch(() => {}); }
  function wantTokens(rows) {
    if (!ext || !ext.key) return;
    for (const r of rows.slice(0, 100)) {
      const c = tokC.get(r.wallet); if ((c && now() - c.t < TOK_TTL) || tokJ.has(r.wallet)) continue;
      tokJ.add(r.wallet); tokQ.push(r.wallet);
    }
    if (tokC.size > 600) tokC.delete(tokC.keys().next().value);
    tokPump();
  }
  /* pump.fun usernames and pictures for market wallets (the names people know them by); one at a time, kept 7 days, misses kept 6 hours. */
  const pfC = new Map(), pfJ = new Set(), pfQ = []; let pfRun = false;
  async function loadPf(w) {
    const r = await ext.fetchImpl((ext.pump || 'https://frontend-api-v3.pump.fun') + '/users/' + w, { headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0 (compatible; Saturn)' } });
    if (!r || !r.ok) throw new Error('pf ' + (r && r.status));
    const j = await r.json() || {}, img = String(j.profile_image || j.profileImage || '');
    return { name: String(j.username || '').slice(0, 40), avatar: /^https:\/\//.test(img) ? img : '' };
  }
  let pfW = 0;
  async function pfWorker() {
    pfW++;
    try {
      while (pfQ.length) {
        const w = pfQ.shift();
        try { pfC.set(w, { t: now(), v: await loadPf(w) }); } catch (e) { pfC.set(w, { t: now() - 7 * 86400000 + 6 * 3600000, v: null }); try { log('champions pump.fun profile', String(e && e.message || e).slice(0, 60)); } catch {} }
        pfJ.delete(w);
        await new Promise(r => setTimeout(r, 120));
      }
    } finally { pfW--; }
  }
  function pfPump() { while (pfW < 8 && pfQ.length > pfW) pfWorker().catch(() => {}); }
  /* a first view waits a few seconds for the queues so the top rows arrive with names and icons already in */
  async function settle(ms) { const end = Date.now() + ms; while ((tokQ.length || tokW || pfQ.length || pfW) && Date.now() < end) await new Promise(r => setTimeout(r, 100)); }
  function wantPf(rows) {
    if (!ext || !ext.fetchImpl) return;
    for (const r of rows.slice(0, 100)) {
      if (!ADDR.test(String(r.wallet || ''))) continue;
      const c = pfC.get(r.wallet); if ((c && now() - c.t < 7 * 86400000) || pfJ.has(r.wallet)) continue;
      pfJ.add(r.wallet); pfQ.push(r.wallet);
    }
    if (pfC.size > 600) pfC.delete(pfC.keys().next().value);
    pfPump();
  }
  const withPf = r => { const c = pfC.get(r.wallet), v = c && c.v; if (!v) return r; const o = { ...r }; if (!o.name && v.name) o.name = v.name; if (!o.avatar && v.avatar) o.avatar = v.avatar; return o; };
  const withTokens = rows => rows.map(r => { const c = tokC.get(r.wallet); const x = withPf(r); return c && c.list.length ? { ...x, tokens: c.list, ...(x.tokenCount == null && c.total ? { tokenCount: c.total } : {}) } : x; });
  async function streaks() {
    const r = await db.query('SELECT wallet, day FROM champ_checkins WHERE day >= $1', [dayOf(now() - 400 * DAY)]);
    const m = new Map(); for (const x of r.rows) { if (!m.has(x.wallet)) m.set(x.wallet, new Set()); m.get(x.wallet).add(x.day); }
    const today = dayOf(now()), rows = [];
    for (const [wallet, days] of m) { const v = streakOf(days, today); if (v > 0) rows.push({ wallet, value: v }); }
    rows.sort((a, b) => b.value - a.value || (a.wallet < b.wallet ? -1 : 1)); rows.forEach((x, i) => { x.rank = i + 1; });
    return { rows };
  }
  /* Perps: Hyperliquid's public leaderboard (every perps trader, profit per window). Cached 5 min; top 200 profitable accounts. */
  const HLW = { '24h': 'day', '7d': 'week', '30d': 'month', all: 'allTime' };
  async function perpsMarket(period) {
    const f = ext && ext.fetchImpl; if (!f) return { error: 'unavailable' };
    const r = await f((ext.hlStats || 'https://stats-data.hyperliquid.xyz/Mainnet/leaderboard'), { headers: { accept: 'application/json' } });
    if (!r.ok) { try { log('champions perps leaderboard http', r.status); } catch {} return { error: 'unavailable' }; }
    /* only accounts that placed a real order through Saturn (the relay's own audit table); the public board's other accounts are bots and vaults nobody can check */
    let mine = null; try { const q = await db.query("SELECT DISTINCT user_addr FROM perps_hl_requests WHERE action_type = 'order' AND state = 'submitted' LIMIT 2000"); mine = new Set(q.rows.map(x => String(x.user_addr).toLowerCase())); } catch (e) { log('champions perps saturn list failed', String(e && e.message || e).slice(0, 80)); mine = new Set(); }
    const j = await r.json(), list = (j && j.leaderboardRows) || [], key = HLW[period], rows = [];
    for (const t of list) {
      const a = String((t && t.ethAddress) || ''); if (!/^0x[0-9a-fA-F]{40}$/.test(a) || !mine.has(a.toLowerCase())) continue;
      const wp = Array.isArray(t.windowPerformances) ? t.windowPerformances.find(x => x && x[0] === key) : null, v = Number(wp && wp[1] && wp[1].pnl);
      if (!(v > 0)) continue;
      const row = { wallet: a, value: +v.toFixed(2) }; if (t.displayName) row.name = String(t.displayName).slice(0, 40); rows.push(row);
    }
    rows.sort((x, y) => y.value - x.value); const top = rows.slice(0, 200); top.forEach((x, i) => { x.rank = i + 1; });
    return { rows: top };
  }
  /* daily realized profit (USD) for one market wallet, last 90 days, from the PnL chart endpoint; kept 10 min, a miss kept 2 min */
  const wcC = new Map();
  async function walletChart(w) {
    const c = wcC.get(w); if (c && now() - c.t < (c.v ? 600000 : 120000)) return c.v;
    let v = null;
    try {
      if (ext && ext.key) {
        const r = await ext.fetchImpl((ext.base || 'https://data.solanatracker.io') + '/v2/pnl/wallets/' + w + '/chart?time_from=' + Math.floor(now() / 1000 - 90 * 86400), { headers: { 'x-api-key': ext.key, accept: 'application/json' } });
        if (r && r.ok) { const j = await r.json(), pts = Array.isArray(j && j.points) ? j.points : []; v = pts.map(p => ({ t: Number(p.time), d: Number(p.activity && p.activity.realizedPnl) })).filter(p => p.t > 0 && Number.isFinite(p.d)); if (!v.length) v = null; }
      }
    } catch {}
    wcC.set(w, { t: now(), v }); if (wcC.size > 300) wcC.delete(wcC.keys().next().value); return v;
  }
  const build = (kind, period) => (async () => { if (kind === 'streaks') return streaks(); if (kind === 'perps') return perpsMarket(period); if (ext && ext.key && marketTraders) { try { const m = await market(period); if (m.rows.length) { try { const own = await traders(period); const mine = new Map((own.rows || []).map(x => [x.wallet, x])); m.rows.forEach(x => { if (mine.has(x.wallet)) x.saturn = true; }); m.own = mine; } catch {} return m; } } catch (e) { log('champions market failed', String(e && e.message || e).slice(0, 160)); } } return traders(period); })();
  async function api(q) {
    const kind = String(q.get('kind') || 'traders'), period = String(q.get('period') || 'all'), w = String(q.get('w') || '');
    const limit = Math.max(1, Math.min(200, parseInt(q.get('limit') || '50', 10) || 50));
    if (kind === 'trader') {
      const chart = ADDR.test(w) ? await walletChart(w) : null;
      if (!ADDR.test(w)) return [400, { ok: false, error: 'bad_wallet' }];
      for (const per of ['30d', '7d', 'all', '24h']) { try { const L = await cached('traders|' + per, () => build('traders', per)); const x = L && L.rows && L.rows.find(y => y.wallet === w); if (x && !x.saturn) return [200, { ok: true, row: { wallet: w, period: per, value: x.value, winRate: x.winRate, trades: x.trades, tokens: x.tokens, unreal: x.unreal, chart } }]; } catch {} }
      return [200, { ok: true, row: null }];
    }
    if (kind === 'creators') return [501, { ok: false, error: 'not_available' }];
    if (kind !== 'traders' && kind !== 'perps' && kind !== 'streaks') return [400, { ok: false, error: 'bad_kind' }];
    if ((kind === 'traders' || kind === 'perps') && !(period in WIN)) return [400, { ok: false, error: 'bad_period' }];
    let r; try { r = await cached(kind + '|' + (kind !== 'streaks' ? period : '-'), () => build(kind, period)); } catch (e) { log('champions failed', String(e && e.message || e).slice(0, 100)); return [503, { ok: false, error: 'unavailable' }]; }
    if (r.error) return [503, { ok: false, error: r.error }];
    if (kind === 'traders' && r.rows && r.rows.length) { try { wantTokens(r.rows.slice(0, limit)); wantPf(r.rows.slice(0, limit)); await settle(q.get('wait') === '0' ? 0 : 1500); } catch {} }
    let mine = ADDR.test(w) ? r.rows.find(x => x.wallet === w) : null; if (!mine && r.own && r.own.has(w)) { const ov = r.own.get(w).value; mine = { rank: r.rows.filter(x => x.value > ov).length + 1, value: ov, projected: true }; }
    return [200, { ok: true, kind, period: kind !== 'streaks' ? period : null, rows: (kind === 'traders' ? (wantTokens(r.rows.slice(0, limit)), wantPf(r.rows.slice(0, limit)), withTokens(r.rows.slice(0, limit))) : r.rows.slice(0, limit)), me: mine ? (mine.projected ? { rank: mine.rank, value: mine.value, projected: true } : { rank: mine.rank, value: mine.value }) : null, total: r.rows.length, at: now() }];
  }
  /* POST body {wallet, day, sig(base58, or base64 when enc='b64')}: sig = ed25519 over checkinMessage(wallet, day) by that wallet. day must be today or yesterday (UTC). */
  async function checkin(b) {
    const wallet = b && b.wallet, day = b && b.day, t = now();
    if (!ADDR.test(String(wallet || '')) || !/^\d{4}-\d{2}-\d{2}$/.test(String(day || '')) || typeof (b && b.sig) !== 'string') return [400, { ok: false, error: 'bad_request' }];
    if (day !== dayOf(t) && day !== dayOf(t - DAY)) return [400, { ok: false, error: 'bad_day' }];
    let sig; try { sig = b.enc === 'b64' ? Uint8Array.from(Buffer.from(b.sig, 'base64')) : b58decode(b.sig); } catch { return [400, { ok: false, error: 'bad_sig' }]; }
    if (!verifyEd25519(wallet, checkinMessage(wallet, day), sig)) return [401, { ok: false, error: 'bad_signature' }];
    await db.query('INSERT INTO champ_checkins(wallet, day, ts) VALUES ($1, $2, $3) ON CONFLICT (wallet, day) DO NOTHING', [wallet, day, t]);
    cache.delete('streaks|-');
    return [200, { ok: true, day }];
  }
  /* r310 reads the (tiny, size-capped) check-in body itself, so src/http.js never touches request bodies */
  function readBody(req, max = 2048) {
    return new Promise((ok, no) => { let n = 0; const chunks = [], t = setTimeout(() => { no(new Error('timeout')); req.destroy(); }, 5000);
      req.on('data', c => { n += c.length; if (n > max) { clearTimeout(t); no(Object.assign(new Error('body_too_large'), { code: 413 })); req.destroy(); } else chunks.push(c); });
      req.on('end', () => { clearTimeout(t); ok(Buffer.concat(chunks).toString('utf8')); }); req.on('error', e => { clearTimeout(t); no(e); }); });
  }
  /* POST /v1/champions/traded {wallet, sig}: the app reports a trade it just made. The server reads that transaction itself and only counts it when it succeeded and the wallet paid for it. */
  async function traded(b) {
    const wallet = b && b.wallet, sig = b && b.sig;
    if (!ADDR.test(String(wallet || '')) || typeof sig !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{60,100}$/.test(sig)) return [400, { ok: false, error: 'bad_request' }];
    if (!rpc) return [503, { ok: false, error: 'unavailable' }];
    let tx; try { tx = await rpc.tx(sig); } catch { return [503, { ok: false, error: 'rpc' }]; }
    if (!tx) return [404, { ok: false, error: 'not_found_yet' }];
    const keys = tx.transaction && tx.transaction.message && tx.transaction.message.accountKeys, payer = keys && (typeof keys[0] === 'string' ? keys[0] : keys[0] && keys[0].pubkey);
    if (payer !== wallet || (tx.meta && tx.meta.err)) return [403, { ok: false, error: 'not_this_wallet' }];
    const t = now();
    await db.query('INSERT INTO saturn_traders(wallet, first_ts, last_ts, n) VALUES ($1, $2, $2, 1) ON CONFLICT (wallet) DO UPDATE SET last_ts = EXCLUDED.last_ts, n = saturn_traders.n + 1', [wallet, t]);
    for (const per of Object.keys(WIN)) cache.delete('traders|' + per);
    return [200, { ok: true }];
  }
  async function handlePost(req) {
    let b; try { b = JSON.parse(await readBody(req)); } catch (e) { return [e.code || 400, { ok: false, error: e.code ? e.message : 'bad_json' }]; }
    try { return req.url && req.url.split('?')[0] === '/v1/champions/traded' ? await traded(b) : await checkin(b); } catch (e) { log('champions checkin failed', String(e && e.message || e).slice(0, 100)); return [503, { ok: false, error: 'unavailable' }]; }
  }
  /* keep the lists warm: build every period in the background (now, then every 50 s) so a phone never waits for a cold build */
  function warm() { for (const per of ['all', '30d', '7d', '24h']) cached('traders|' + per, () => build('traders', per)).catch(() => {}); }
  return { api, checkin, handlePost, warm };
}
