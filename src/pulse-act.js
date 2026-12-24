import { pmRows, pmRow } from './pm-v2.js';
import { classifyFills, unrealized } from './perp-pos.js';
/* r224 Pulse activity: big public trades from Saturn's other markets, for the Pulse feed. READ-ONLY (no keys, no signing, no orders).
 * Perps  : Hyperliquid main perps — public `trades` WebSocket. Fills of one taker order share a hash and are summed into one trade.
 * Stocks : Hyperliquid Trade.xyz equity markets (dex 'xyz') — same stream.
 *          For the biggest trades the taker's own fills are asked for (WebSocket `post` info userFills, rate-limited) to learn
 *          "Open Long" / "Close Short" and Hyperliquid's closedPnl; and for opens the position leverage (clearinghouseState).
 *          If that lookup fails the row stays a plain Buy / Sell — nothing is guessed.
 * Predict: Polymarket public data-api /trades (taker trades >= $500), outcome + price; current price from the CLOB midpoint.
 * P&L    : closes -> Hyperliquid's closedPnl (realized). Opens -> size x (mid now - entry) x direction (unrealized).
 *          Unknown open/close -> the fill vs the mid now ("since this trade"). Polymarket buys -> shares x (mid now - price). Sells -> none.
 * Fixed hosts only. */
export const PA_HL_WS = 'wss://api.hyperliquid.xyz/ws';
const PM_DATA = 'https://data-api.polymarket.com/v2', PM_CLOB = 'https://clob.polymarket.com';
const B58A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function b58hex(hex) {   /* 32-byte tx hash -> base58 id (Pulse's comment rooms use base58 keys) */
  if (typeof hex !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(hex)) return null;
  let n = BigInt(hex), s = ''; if (n === 0n) return null; while (n > 0n) { s = B58A[Number(n % 58n)] + s; n /= 58n; } return s.length >= 32 ? s : s.padStart(32, '1');
}
const num = v => { const n = typeof v === 'string' ? Number(v) : v; return typeof n === 'number' && Number.isFinite(n) ? n : null; };
const COIN = /^([a-z]{1,8}:)?[A-Za-z0-9]{1,20}$/, ADDR = /^0x[0-9a-fA-F]{40}$/;
const clean = (v, n = 120) => typeof v === 'string' ? v.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, n) : '';

export function createPulseActivity({ WebSocketImpl = null, fetchImpl = globalThis.fetch, now = Date.now, log = () => {}, mainCoins = [], stockCoins = [],
  setTimeoutImpl = setTimeout, clearTimeoutImpl = clearTimeout, setIntervalImpl = setInterval, clearIntervalImpl = clearInterval,
  minPerp = 25000, minStock = 5000, minPm = 500, maxItems = 1200, onTrade = null, hookMin = 500, hlInfo = null, hlInfoFailRef = null } = {}) {
  const items = [];                  /* newest first */
  const byId = new Map();
  const mids = new Map();            /* coin -> {px, at} */
  const agg = new Map();             /* hash -> pending fill group */
  const pmMid = new Map();           /* token -> {mid, at} */
  const queue = [];                  /* enrichment */
  const pmq = [];                    /* Polymarket position lookups */
  let ws = null, open = false, openAt = 0, closeLogs = 0, errLogs = 0, retry = 1000, rt = null, hb = null, lastMsg = 0, postId = 1, running = false, pmTimer = null, enTimer = null, flushTimer = null, statTimer = null, midTimer = null, pmEnTimer = null;
  const pend = new Map();            /* post id -> resolve */
  const stats = { hlMsgs: 0, fills: 0, perps: 0, stocks: 0, pm: 0, enrichOk: 0, enrichFail: 0, pmErr: 0, lastErr: null };
  const main = [...new Set(mainCoins)].filter(c => COIN.test(c) && !c.includes(':')).slice(0, 80);
  const stk = [...new Set(stockCoins)].filter(c => /^xyz:[A-Z0-9]{1,12}$/.test(c)).slice(0, 80);
  const isStock = c => c.startsWith('xyz:');

  const hooked = new Set();
  /* r230: every verified trade of at least hookMin USD (default $500) is offered once to the Pulse publishing queue, also the ones below the old list floors.
   * view() gives the row as Pulse shows it (with its P&L at that moment), so what is published is what the data says when the cycle runs. */
  const recentTr = new Map();   /* r234: the same trader repeating the same trade (bots slicing one order) is one event, not a flood */
  function hook(it) { if (!onTrade || !(it.usd >= hookMin) || hooked.has(it.id)) return;
    { const k = it.who + '|' + (it.coin || it.sym) + '|' + it.side, last = recentTr.get(k), t = now(); if (last && t - last < 20 * 60000) return; recentTr.set(k, t); if (recentTr.size > 5000) recentTr.delete(recentTr.keys().next().value); }
    hooked.add(it.id); if (hooked.size > 20000) hooked.delete(hooked.keys().next().value); try { onTrade(it, () => ({ ...it, pnl: pnl(it) })); } catch {} }
  function add(it) { hook(it); if (byId.has(it.id)) return; byId.set(it.id, it);
     items.unshift(it); items.sort((a, b) => b.at - a.at);
     /* r289 when the list is full the kind with the MOST items gives up its oldest one, so a flood of prediction trades cannot push every perp / stock / token trade out */
     while (items.length > maxItems) { const n = {}; for (const x of items) n[x.kind] = (n[x.kind] || 0) + 1; const big = Object.keys(n).sort((a, b) => n[b] - n[a])[0]; let i = items.length - 1; while (i > 0 && items[i].kind !== big) i--; byId.delete(items.splice(i, 1)[0].id); } }

  /* ---------- Hyperliquid ---------- */
  function connect() {
    if (!running || ws || !WebSocketImpl) return;
    let s; try { s = new WebSocketImpl(PA_HL_WS); } catch (e) { stats.lastErr = String(e && e.message || e).slice(0, 80); schedule(); return; }
    ws = s; open = false;
    const on = (ev, f) => { if (typeof s.on === 'function') s.on(ev, f); else s.addEventListener(ev, f); };
    on('open', () => { if (ws !== s) return; open = true; openAt = now(); lastMsg = now();   /* r227: retry is no longer reset on open (a socket that is closed straight after opening looped every ~1.7 s); it resets once the socket has stayed up */
      const sub = x => { try { s.send(JSON.stringify({ method: 'subscribe', subscription: x })); } catch {} };
      sub({ type: 'allMids' }); if (stk.length) sub({ type: 'allMids', dex: 'xyz' });
      for (const c of main) sub({ type: 'trades', coin: c }); for (const c of stk) sub({ type: 'trades', coin: c });
      log('pulse-act: hl open', main.length + '+' + stk.length + ' coins'); });
    on('message', ev => { if (ws !== s) return; lastMsg = now(); stats.hlMsgs++; if (errLogs < 5) { try { const t = typeof ev === 'string' ? ev : (ev && typeof ev.data === 'string' ? ev.data : ''); if (t.length < 600 && /"channel"\s*:\s*"error"/.test(t)) { errLogs++; log('pulse-act: hl error ' + t.slice(0, 200)); } } catch {} } handle(typeof ev === 'object' && ev && 'data' in ev && !(ev instanceof Uint8Array) ? ev.data : ev); });
    on('close', (c, rsn) => { if (ws !== s) return; if (openAt && now() - openAt > 20000) retry = 1000; if (closeLogs++ < 5) { try { log('pulse-act: hl closed code=' + (typeof c === 'number' ? c : (c && c.code)) + ' after ' + (openAt ? now() - openAt : 0) + 'ms ' + String(rsn && rsn.toString ? rsn.toString() : (c && c.reason) || '').slice(0, 80)); } catch {} } ws = null; open = false; openAt = 0; for (const r of pend.values()) r(null); pend.clear(); schedule(); });
    on('error', e => { stats.lastErr = String(e && (e.message || e.type) || 'error').slice(0, 80); try { s.close(); } catch {} });
  }
  function schedule() { if (!running || rt) return; const w = retry; retry = Math.min(60000, retry * 2); rt = setTimeoutImpl(() => { rt = null; connect(); }, w); }
  function handle(raw) {
    let m; try { m = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8')); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (m.channel === 'allMids' && m.data && m.data.mids) { const t = now(), dex = m.data.dex || '';
      for (const [k, v] of Object.entries(m.data.mids)) { const p = num(v); if (p > 0 && COIN.test(k)) mids.set(dex && !k.includes(':') ? dex + ':' + k : k, { px: p, at: t }); } return; }
    if (m.channel === 'trades' && Array.isArray(m.data)) { for (const f of m.data) fill(f); return; }
    if (m.channel === 'post' && m.data && typeof m.data.id === 'number') { const r = pend.get(m.data.id); if (r) { pend.delete(m.data.id); r(m.data.response || null); } }
  }
  function fill(f) {
    if (!f || typeof f.coin !== 'string' || !COIN.test(f.coin)) return; const px = num(f.px), sz = num(f.sz), t = num(f.time);
    if (!(px > 0) || !(sz > 0) || !(t > 0) || (f.side !== 'B' && f.side !== 'A') || !Array.isArray(f.users) || f.users.length !== 2) return;
    const taker = f.side === 'B' ? f.users[0] : f.users[1]; if (!ADDR.test(taker || '')) return;
    stats.fills++;
    const zero = !/^0x[0-9a-fA-F]{64}$/.test(f.hash || '') || /^0x0+$/.test(f.hash);
    const key = (zero ? 'tid' + f.tid : f.hash) + '|' + f.coin + '|' + taker;
    let g = agg.get(key); if (!g) { g = { coin: f.coin, side: f.side, taker: taker.toLowerCase(), hash: zero ? null : f.hash, sz: 0, ntl: 0, t, last: 0 }; agg.set(key, g); }
    g.sz += sz; g.ntl += sz * px; g.last = now();
  }
  function flush() {
    const t = now();
    for (const [k, g] of agg) { if (t - g.last < 2500) continue; agg.delete(k);
      const stock = isStock(g.coin), min = stock ? minStock : minPerp; if (g.ntl < Math.min(min, onTrade ? hookMin : min)) continue;
      const id = (stock ? 's_' : 'p_') + (g.hash || k).slice(0, 80) + (g.hash ? '_' + g.coin : '');
      const it = { id, kind: stock ? 'stock' : 'perp', at: g.t, who: g.taker, name: null, sym: stock ? g.coin.slice(4) : g.coin, coin: g.coin, side: g.side === 'B' ? 'buy' : 'sell',
        sz: g.sz, px: g.ntl / g.sz, usd: g.ntl, dir: null, lev: null, closedPnl: null, hash: g.hash, room: g.hash ? b58hex(g.hash) : null };
      if (g.ntl >= min) { add(it); stats[stock ? 'stocks' : 'perps']++; } else hook(it);
      if (g.hash && queue.length < 150) queue.push(it);
    }
  }
  /* r238: position reads and prices go over Hyperliquid's HTTP info endpoint when given (the WebSocket "post" answered nothing in production) */
  async function midsPoll() {
    if (!hlInfo) return;
    for (const body of [{ type: 'allMids' }, ...(stk.length ? [{ type: 'allMids', dex: 'xyz' }] : [])]) {
      const j = await hlInfo(body); if (!j || typeof j !== 'object') { stats.midErr = (stats.midErr || 0) + 1; continue; }
      const t = now(), dex = body.dex || '';
      for (const [k, v] of Object.entries(j)) { const p = num(v); if (p > 0 && COIN.test(k)) mids.set(dex && !k.includes(':') ? dex + ':' + k : k, { px: p, at: t }); }
    }
  }
  function post(payload) {
    if (hlInfo) return hlInfo(payload).then(j => j == null ? null : { payload: { data: j } });
    return new Promise(res => { if (!ws || !open) return res(null); const id = postId++; pend.set(id, res);
      try { ws.send(JSON.stringify({ method: 'post', id, request: { type: 'info', payload } })); } catch { pend.delete(id); return res(null); }
      setTimeoutImpl(() => { if (pend.has(id)) { pend.delete(id); res(null); } }, 8000); });
  }
  async function enrichOne() {
    while (queue.length && now() - queue[0].at > 900000) queue.shift();
    if (hlInfo && typeof hlInfo.cooling === 'function' && hlInfo.cooling()) return;   /* Hyperliquid just rate-limited this server: wait, keep the queue */
    const it = queue.sort((a, b) => b.usd - a.usd).shift(); if (!it) return;
    const r = await post({ type: 'userFillsByTime', user: it.who, startTime: Math.max(0, Math.floor(it.at) - 120000), endTime: Math.floor(it.at) + 120000 });   /* r2xx: the fill's own minute, so a busy account (more than 2000 newer fills) no longer fails with "fill not in userFills" */
    const fills = r && r.payload && Array.isArray(r.payload.data) ? r.payload.data : null;
    if (!fills) { stats.lastErr = 'userFills ' + (r ? JSON.stringify(r).slice(0, 120) : 'no answer'); it.tries = (it.tries || 0) + 1; if (it.tries < 5 && queue.length < 150) queue.push(it); else stats.enrichFail++; return; }   /* no answer is retried, not dropped */
    const mine = fills.filter(f => f && f.hash === it.hash && f.coin === it.coin);
    if (!mine.length) { stats.enrichFail++; stats.lastErr = 'fill not in userFills (' + fills.length + ' fills, coin ' + it.coin + ')'; return; }
    const c = classifyFills(mine);                       /* position event from the signed position before/after the fills, never from Buy/Sell */
    if (!c) { stats.enrichFail++; return; }
    it.act = c.act; it.dir = c.dir; it.fee = c.fee; it.startPos = c.start; it.endPos = c.end;
    if (c.closing && c.net !== null) { it.closedPnl = c.net; it.grossPnl = c.closedPnl; it.entryPx = c.entryPx; }
    stats.enrichOk++; it.enr = 1;
    if (c.end !== 0) {                                  /* a position remains: read it (size, entry, leverage, funding) for its own unrealized P&L */
      const q = await post(isStock(it.coin) ? { type: 'clearinghouseState', user: it.who, dex: 'xyz' } : { type: 'clearinghouseState', user: it.who });
      const ap = q && q.payload && q.payload.data && Array.isArray(q.payload.data.assetPositions) ? q.payload.data.assetPositions : [];
      const p = ap.map(x => x && x.position).find(x => x && (x.coin === it.coin || x.coin === it.coin.replace(/^xyz:/, '')));
      if (p) {
        const lv = p.leverage ? num(p.leverage.value) : null; if (lv > 0 && lv <= 100) it.lev = Math.round(lv);
        const szi = num(p.szi), ep = num(p.entryPx), fund = p.cumFunding ? num(p.cumFunding.sinceOpen) : null;
        if (szi !== null && ep > 0 && Math.abs(szi) > 0 && (szi > 0) === (c.end > 0)) it.pos = { szi, entryPx: ep, funding: fund || 0 };
      }
    }
  }

  /* ---------- Polymarket ---------- */
  async function getJson(u) { const r = await fetchImpl(u, { headers: { accept: 'application/json' } }); if (!r.ok) throw new Error('http ' + r.status); return r.json(); }
  async function pmPoll() {
    try {
      const j = await getJson(PM_DATA + '/trades?limit=100&taker_only=true&filter_type=CASH&filter_amount=' + minPm);
      const rows = pmRows(j).map(pmRow);
      for (const x of rows) {
        const size = num(x.size), price = num(x.price), ts = num(x.timestamp), tok = typeof x.asset === 'string' && /^\d{6,90}$/.test(x.asset) ? x.asset : null;
        if (!(size > 0) || !(price > 0 && price < 1) || !(ts > 0) || !tok || (x.side !== 'BUY' && x.side !== 'SELL')) continue;
        const hash = /^0x[0-9a-fA-F]{64}$/.test(x.transactionHash || '') ? x.transactionHash : null; if (!hash) continue;
        const usd = size * price; if (usd < minPm) continue;
        const who = ADDR.test(x.proxyWallet || '') ? x.proxyWallet.toLowerCase() : null; if (!who) continue;
        const id = 'm_' + hash + '_' + tok.slice(-10);
        const pit = { id, kind: 'predict', at: ts * 1000, who, name: clean(x.name, 30) || clean(x.pseudonym, 30) || null, sym: clean(x.outcome, 24) || '?', title: clean(x.title, 120), slug: clean(x.eventSlug || x.slug, 200),
          icon: /^https:\/\/[a-z0-9.-]+\//i.test(x.icon || '') ? String(x.icon).slice(0, 300) : null, token: tok, side: x.side === 'BUY' ? 'buy' : 'sell', sz: size, px: price, usd, hash, room: b58hex(hash) }; add(pit); { const st = byId.get(id); if (st && !st.enr && !st.pos && pmq.length < 80 && !pmq.includes(st)) pmq.push(st); }
      }
      stats.pm = items.filter(i => i.kind === 'predict').length;
      /* current prices for the buys on show */
      const toks = [...new Set(items.filter(i => i.kind === 'predict' && i.side === 'buy').map(i => i.token))].filter(t => { const c = pmMid.get(t); return !c || now() - c.at > 60000; }).slice(0, 25);
      await Promise.all(toks.map(async t => { try { const m = await getJson(PM_CLOB + '/midpoint?token_id=' + t); const v = num(m && m.mid); if (v >= 0 && v <= 1) pmMid.set(t, { mid: v, at: now() }); } catch {} }));
      if (pmMid.size > 2000) pmMid.clear();
    } catch (e) { stats.pmErr++; stats.pmLastErr = String(e && e.message || e).slice(0, 80); }
  }

  /* the trader's own position in this outcome (average price, size) gives the P&L of the position, not of one fill */
  async function enrichPm() {
    while (pmq.length && now() - pmq[0].at > 900000) pmq.shift();
    const it = pmq.sort((a, b) => b.usd - a.usd).shift(); if (!it) return false;
    try {
      const rows = pmRows(await getJson(PM_DATA + '/positions?user=' + it.who + '&limit=100')).map(pmRow);
      const p = rows.find(x => x && String(x.asset) === it.token); const avg = p ? num(p.avgPrice) : null, size = p ? num(p.size) : null;
      if (avg > 0 && avg < 1 && size >= 0) it.pos = { avg, size };
    } catch { stats.pmErr++; }
    it.enr = 1; return true;
  }

  /* ---------- output ---------- */
  function pnl(it) {
    const t = now();
    if (it.kind === 'predict') {
      if (!it.pos) return null;                          /* no verified position of this trader -> no figure */
      if (it.side === 'sell') { const usd = it.sz * (it.px - it.pos.avg); return { kind: 'realized', usd, pct: (it.px / it.pos.avg - 1) * 100, entry: it.pos.avg, at: t }; }
      const m = pmMid.get(it.token); if (!m || t - m.at > 300000 || !(it.pos.size > 0)) return null;
      return { kind: 'unrealized', usd: it.pos.size * (m.mid - it.pos.avg), pct: (m.mid / it.pos.avg - 1) * 100, now: m.mid, entry: it.pos.avg, at: m.at };
    }
    if (it.closedPnl != null) { const cost = it.entryPx > 0 ? it.sz * it.entryPx : it.usd; return { kind: 'realized', usd: it.closedPnl, pct: cost > 0 ? it.closedPnl / cost * 100 : null, entry: it.entryPx > 0 ? it.entryPx : null, at: t }; }
    if (!it.pos) return null;                          /* no verified position, no figure (a single fill does not give a lifetime P&L) */
    const m = mids.get(it.coin); if (!m || t - m.at > 120000) return null;
    const u = unrealized({ szi: it.pos.szi, entryPx: it.pos.entryPx, mark: m.px, funding: it.pos.funding });
    return u ? { kind: 'unrealized', usd: u.usd, pct: u.pct, now: m.px, entry: it.pos.entryPx, at: m.at } : null;
  }
  function list({ since = 0, kind = null, limit = 150 } = {}) {
    return items.filter(i => i.at > since && (!kind || i.kind === kind)).slice(0, limit).map(i => ({ ...i, pnl: pnl(i) }));
  }
  return Object.freeze({
    start() { if (running) return; running = true; connect();
      hb = setIntervalImpl(() => { if (ws && open) { if (now() - lastMsg > 70000) { try { ws.close(); } catch {} } else try { ws.send('{"method":"ping"}'); } catch {} } }, 30000);
      flushTimer = setIntervalImpl(flush, 1000); if (hlInfo) { midsPoll().catch(() => {}); midTimer = setIntervalImpl(() => { midsPoll().catch(() => {}); }, 30000); } statTimer = setIntervalImpl(() => { try { log('pulse-act: stats ' + JSON.stringify({ ...stats, hlInfoFail: typeof hlInfoFailRef === 'function' ? hlInfoFailRef() : null, items: items.length, queue: queue.length, mids: mids.size })); } catch {} }, 60000); enTimer = setIntervalImpl(() => { enrichOne().catch(() => {}); }, Number(process.env.PULSE_ENRICH_MS) > 0 ? Number(process.env.PULSE_ENRICH_MS) : 5000);   /* r768: 20 s -> 5 s; hlInfo.cooling() still pauses it after a 429 */ pmEnTimer = setIntervalImpl(() => { enrichPm().catch(() => {}); }, 1500);   /* r242: the Polymarket position lookup has its own clock (it never ran while Hyperliquid trades were waiting) */   /* r241: 5 s (userFills weighs 20 of Hyperliquid's 1200 per minute per IP, shared with Saturn's other reads). r239: 3 s keeps userFills under Hyperliquid's per-IP weight limit; r234: trades arrive faster than one read per 4 s, so most published rows never got their position */
      pmTimer = setIntervalImpl(() => { pmPoll().catch(() => {}); }, 8000); pmPoll().catch(() => {});
      for (const x of [hb, flushTimer, statTimer, midTimer, enTimer, pmEnTimer, pmTimer]) if (x && x.unref) x.unref(); },
    stop() { running = false; for (const x of [hb, flushTimer, statTimer, midTimer, enTimer, pmEnTimer, pmTimer]) if (x) clearIntervalImpl(x); if (rt) clearTimeoutImpl(rt); rt = null; const s = ws; ws = null; try { s && s.close(); } catch {} },
    list, stats: () => ({ ...stats, items: items.length, mids: mids.size, open, queue: queue.length }),
    _t: { fill, flush, handle, pmPoll, midsPoll, enrichOne, enrichPm, items, mids, pmMid, queue }
  });
}
