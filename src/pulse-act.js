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
const PM_DATA = 'https://data-api.polymarket.com', PM_CLOB = 'https://clob.polymarket.com';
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
  minPerp = 25000, minStock = 5000, minPm = 500, maxItems = 300, onTrade = null, hookMin = 500 } = {}) {
  const items = [];                  /* newest first */
  const byId = new Map();
  const mids = new Map();            /* coin -> {px, at} */
  const agg = new Map();             /* hash -> pending fill group */
  const pmMid = new Map();           /* token -> {mid, at} */
  const queue = [];                  /* enrichment */
  let ws = null, open = false, openAt = 0, closeLogs = 0, errLogs = 0, retry = 1000, rt = null, hb = null, lastMsg = 0, postId = 1, running = false, pmTimer = null, enTimer = null, flushTimer = null;
  const pend = new Map();            /* post id -> resolve */
  const stats = { hlMsgs: 0, fills: 0, perps: 0, stocks: 0, pm: 0, enrichOk: 0, enrichFail: 0, pmErr: 0, lastErr: null };
  const main = [...new Set(mainCoins)].filter(c => COIN.test(c) && !c.includes(':')).slice(0, 80);
  const stk = [...new Set(stockCoins)].filter(c => /^xyz:[A-Z0-9]{1,12}$/.test(c)).slice(0, 80);
  const isStock = c => c.startsWith('xyz:');

  const hooked = new Set();
  /* r230: every verified trade of at least hookMin USD (default $500) is offered once to the Pulse publishing queue, also the ones below the old list floors.
   * view() gives the row as Pulse shows it (with its P&L at that moment), so what is published is what the data says when the cycle runs. */
  function hook(it) { if (!onTrade || !(it.usd >= hookMin) || hooked.has(it.id)) return; hooked.add(it.id); if (hooked.size > 20000) hooked.delete(hooked.keys().next().value); try { onTrade(it, () => ({ ...it, pnl: pnl(it) })); } catch {} }
  function add(it) { hook(it); if (byId.has(it.id)) return; byId.set(it.id, it);
     items.unshift(it); items.sort((a, b) => b.at - a.at); while (items.length > maxItems) byId.delete(items.pop().id); }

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
  function post(payload) {
    return new Promise(res => { if (!ws || !open) return res(null); const id = postId++; pend.set(id, res);
      try { ws.send(JSON.stringify({ method: 'post', id, request: { type: 'info', payload } })); } catch { pend.delete(id); return res(null); }
      setTimeoutImpl(() => { if (pend.has(id)) { pend.delete(id); res(null); } }, 8000); });
  }
  async function enrichOne() {
    while (queue.length && now() - queue[0].at > 900000) queue.shift();
    const it = queue.sort((a, b) => b.usd - a.usd).shift(); if (!it) return;
    const r = await post({ type: 'userFills', user: it.who });
    const fills = r && r.payload && Array.isArray(r.payload.data) ? r.payload.data : null;
    if (!fills) { stats.enrichFail++; return; }
    const mine = fills.filter(f => f && f.hash === it.hash && f.coin === it.coin);
    if (!mine.length) { stats.enrichFail++; return; }
    const dir = clean(mine[0].dir, 20); let cp = 0, any = false; for (const f of mine) { const v = num(f.closedPnl); if (v != null) { cp += v; any = true; } }
    it.dir = /^(Open|Close) (Long|Short)$/.test(dir) ? dir : null;
    if (it.dir && it.dir.startsWith('Close') && any) it.closedPnl = cp;
    stats.enrichOk++;
    if (it.dir && it.dir.startsWith('Open')) {
      const c = await post(isStock(it.coin) ? { type: 'clearinghouseState', user: it.who, dex: 'xyz' } : { type: 'clearinghouseState', user: it.who });
      const ap = c && c.payload && c.payload.data && Array.isArray(c.payload.data.assetPositions) ? c.payload.data.assetPositions : [];
      const p = ap.map(x => x && x.position).find(x => x && (x.coin === it.coin || x.coin === it.coin.replace(/^xyz:/, '')));
      const lv = p && p.leverage ? num(p.leverage.value) : null; if (lv > 0 && lv <= 100) it.lev = Math.round(lv);
    }
  }

  /* ---------- Polymarket ---------- */
  async function getJson(u) { const r = await fetchImpl(u, { headers: { accept: 'application/json' } }); if (!r.ok) throw new Error('http ' + r.status); return r.json(); }
  async function pmPoll() {
    try {
      const j = await getJson(PM_DATA + '/trades?limit=100&takerOnly=true&filterType=CASH&filterAmount=' + minPm);
      const rows = Array.isArray(j) ? j : [];
      for (const x of rows) {
        const size = num(x.size), price = num(x.price), ts = num(x.timestamp), tok = typeof x.asset === 'string' && /^\d{6,90}$/.test(x.asset) ? x.asset : null;
        if (!(size > 0) || !(price > 0 && price < 1) || !(ts > 0) || !tok || (x.side !== 'BUY' && x.side !== 'SELL')) continue;
        const hash = /^0x[0-9a-fA-F]{64}$/.test(x.transactionHash || '') ? x.transactionHash : null; if (!hash) continue;
        const usd = size * price; if (usd < minPm) continue;
        const who = ADDR.test(x.proxyWallet || '') ? x.proxyWallet.toLowerCase() : null; if (!who) continue;
        const id = 'm_' + hash + '_' + tok.slice(-10);
        add({ id, kind: 'predict', at: ts * 1000, who, name: clean(x.name, 30) || clean(x.pseudonym, 30) || null, sym: clean(x.outcome, 24) || '?', title: clean(x.title, 120), slug: clean(x.eventSlug || x.slug, 200),
          icon: /^https:\/\/[a-z0-9.-]+\//i.test(x.icon || '') ? String(x.icon).slice(0, 300) : null, token: tok, side: x.side === 'BUY' ? 'buy' : 'sell', sz: size, px: price, usd, hash, room: b58hex(hash) });
      }
      stats.pm = items.filter(i => i.kind === 'predict').length;
      /* current prices for the buys on show */
      const toks = [...new Set(items.filter(i => i.kind === 'predict' && i.side === 'buy').map(i => i.token))].filter(t => { const c = pmMid.get(t); return !c || now() - c.at > 60000; }).slice(0, 25);
      await Promise.all(toks.map(async t => { try { const m = await getJson(PM_CLOB + '/midpoint?token_id=' + t); const v = num(m && m.mid); if (v >= 0 && v <= 1) pmMid.set(t, { mid: v, at: now() }); } catch {} }));
      if (pmMid.size > 2000) pmMid.clear();
    } catch (e) { stats.pmErr++; stats.lastErr = 'pm ' + String(e && e.message || e).slice(0, 60); }
  }

  /* ---------- output ---------- */
  function pnl(it) {
    const t = now();
    if (it.kind === 'predict') { if (it.side !== 'buy') return null; const m = pmMid.get(it.token); if (!m || t - m.at > 300000) return null;
      return { kind: 'unrealized', usd: it.sz * (m.mid - it.px), pct: (m.mid / it.px - 1) * 100, now: m.mid, at: m.at }; }
    if (it.closedPnl != null) { const cost = it.usd; return { kind: 'realized', usd: it.closedPnl, pct: cost > 0 ? it.closedPnl / cost * 100 : null, at: t }; }
    const m = mids.get(it.coin); if (!m || t - m.at > 120000) return null;
    const long = it.dir ? /Long$/.test(it.dir) : it.side === 'buy', d = long ? 1 : -1;
    if (it.dir && it.dir.startsWith('Close')) return null;
    return { kind: it.dir ? 'unrealized' : 'mark', usd: it.sz * (m.px - it.px) * d, pct: (m.px / it.px - 1) * 100 * d, now: m.px, at: m.at };
  }
  function list({ since = 0, kind = null, limit = 150 } = {}) {
    return items.filter(i => i.at > since && (!kind || i.kind === kind)).slice(0, limit).map(i => ({ ...i, pnl: pnl(i) }));
  }
  return Object.freeze({
    start() { if (running) return; running = true; connect();
      hb = setIntervalImpl(() => { if (ws && open) { if (now() - lastMsg > 70000) { try { ws.close(); } catch {} } else try { ws.send('{"method":"ping"}'); } catch {} } }, 30000);
      flushTimer = setIntervalImpl(flush, 1000); enTimer = setIntervalImpl(() => { enrichOne().catch(() => {}); }, 4000);
      pmTimer = setIntervalImpl(() => { pmPoll().catch(() => {}); }, 20000); pmPoll().catch(() => {});
      for (const x of [hb, flushTimer, enTimer, pmTimer]) if (x && x.unref) x.unref(); },
    stop() { running = false; for (const x of [hb, flushTimer, enTimer, pmTimer]) if (x) clearIntervalImpl(x); if (rt) clearTimeoutImpl(rt); rt = null; const s = ws; ws = null; try { s && s.close(); } catch {} },
    list, stats: () => ({ ...stats, items: items.length, mids: mids.size, open, queue: queue.length }),
    _t: { fill, flush, handle, pmPoll, enrichOne, items, mids, pmMid, queue }
  });
}
