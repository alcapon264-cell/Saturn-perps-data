import { pmRows, pmRow } from './pm-v2.js';
/* Pulse trader profile for the 0x traders on Pulse (Hyperliquid perps / stocks, Polymarket predictions). READ-ONLY, public data only.
 *   Hyperliquid: info API  clearinghouseState (balance, open positions, leverage, funding)  +  userFills (the trader's own fills -> realized P&L, win rate, trades)
 *   Polymarket:  data-api  /value, /positions, /closed-positions
 * Every number comes from the exchange's own response for THAT address. A figure the data cannot give is null (the app says so); nothing is estimated or sample data. */
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const num = v => { if (v === null || v === undefined || v === '') return null; const n = Number(v); return Number.isFinite(n) ? n : null; };
const iconUrl = v => typeof v === 'string' && /^https:\/\/[^\s<>"']{4,280}$/.test(v) ? v : null;
const clean = (v, n) => typeof v === 'string' ? v.replace(/[\u0000-\u001f<>]/g, '').slice(0, n) : '';
const DAY = 86400000;

export function createPulseTrader({ fetchImpl = globalThis.fetch, now = Date.now, hlBase = 'https://api.hyperliquid.xyz', pmData = 'https://data-api.polymarket.com/v2', ttlMs = 8000, timeoutMs = 8000 } = {}) {
  const cache = new Map(), inflight = new Map();
  async function hlPost(body) { const r = await fetchImpl(hlBase + '/info', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined }); if (!r.ok) throw new Error('hl ' + r.status); return r.json(); }
  async function pmGet(path) { const r = await fetchImpl(pmData + path, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined }); if (!r.ok) throw new Error('pm ' + r.status); return r.json(); }

  function positions(st, stock) {
    const ap = st && Array.isArray(st.assetPositions) ? st.assetPositions : [], out = [];
    for (const a of ap) { const p = a && a.position; if (!p) continue; const szi = num(p.szi), ep = num(p.entryPx); if (szi === null || !(ep > 0) || szi === 0) continue;
      const funding = p.cumFunding ? num(p.cumFunding.sinceOpen) : null, up = num(p.unrealizedPnl), pv = num(p.positionValue), lv = p.leverage ? num(p.leverage.value) : null;
      out.push({ coin: clean(String(p.coin), 24), sym: clean(String(p.coin).replace(/^xyz:/, ''), 24), stock, side: szi > 0 ? 'Long' : 'Short', size: Math.abs(szi), entryPx: ep, value: pv, lev: lv > 0 && lv <= 100 ? Math.round(lv) : null,
        pnl: up === null ? null : up - (funding || 0), cost: Math.abs(szi) * ep, funding: funding || 0 }); }
    return out;
  }
  /* fills of one order share a hash; a "trade" is one order, a close is an order that realized P&L */
  function fillStats(fills, t) {
    const from = t - 30 * DAY, rows = (Array.isArray(fills) ? fills : []).filter(f => f && num(f.time) >= from && typeof f.coin === 'string'), by = new Map();
    for (const f of rows) { const k = (f.hash || f.oid || f.tid) + '|' + f.coin; let g = by.get(k); if (!g) by.set(k, g = { coin: f.coin, t: num(f.time), pnl: 0, fee: 0, closes: false, notional: 0, dir: /^[A-Za-z >]{1,24}$/.test(f.dir || '') ? f.dir : '' }); g.pnl += num(f.closedPnl) || 0; g.fee += num(f.fee) || 0; g.t = Math.max(g.t, num(f.time)); g.notional += (num(f.sz) || 0) * (num(f.px) || 0); if (/^Close|>/.test(f.dir || '') || num(f.closedPnl)) g.closes = true; }
    const gs = [...by.values()].sort((a, b) => a.t - b.t), closes = gs.filter(g => g.closes), net = gs.reduce((a, g) => a + g.pnl - g.fee, 0), wins = closes.filter(g => g.pnl - g.fee > 0).length;
    let run = 0; const curve = gs.map(g => ({ t: g.t, v: (run += g.pnl - g.fee) }));
    const isSt = g => g.coin.startsWith('xyz:'), sts = gs.filter(isSt), wk = gs.filter(g => g.t >= t - 7 * DAY), wkc = wk.filter(g => g.closes);
    const extra = { perpTrades: gs.length - sts.length, stockTrades: sts.length, stockCoins: new Set(sts.map(g => g.coin)).size, stockNotional: sts.reduce((a, g) => a + g.notional, 0), weekCloses: wkc.length, weekNet: wk.reduce((a, g) => a + g.pnl - g.fee, 0) };
    return { ...extra, windowDays: 30, trades: gs.length, closes: closes.length, wins, winRate: closes.length ? wins / closes.length * 100 : null, realized: gs.length ? net : null, curve: curve.length > 400 ? curve.filter((_, i) => i % Math.ceil(curve.length / 400) === 0) : curve,
      orders: gs.slice(-800).reverse().map(g => ({ sym: clean(g.coin.replace(/^xyz:/, ''), 24), stock: g.coin.startsWith('xyz:'), at: g.t, dir: g.dir, notional: g.notional, usd: g.closes ? g.pnl - g.fee : null })),
      recent: closes.slice(-1000).reverse().map(g => ({ sym: clean(g.coin.replace(/^xyz:/, ''), 24), stock: g.coin.startsWith('xyz:'), at: g.t, usd: g.pnl - g.fee, notional: g.notional })),
      covers: rows.length >= 2000 ? 'last 2,000 fills' : 'last 30 days' };
  }
  async function hl(addr) {
    const [main, xyz, fills, spot] = await Promise.all([hlPost({ type: 'clearinghouseState', user: addr }), hlPost({ type: 'clearinghouseState', user: addr, dex: 'xyz' }).catch(() => null), hlPost({ type: 'userFills', user: addr }).catch(() => null), hlPost({ type: 'spotClearinghouseState', user: addr }).catch(() => null)]);
    const ps = [...positions(main, false), ...positions(xyz, true)], t = now(), av = (main && main.marginSummary ? num(main.marginSummary.accountValue) : null), avx = xyz && xyz.marginSummary ? num(xyz.marginSummary.accountValue) : null;
    /* r+ a wallet whose money sits in its Spot account (or that uses a unified account) shows 0 in the perps account: count the dollar-pegged spot coins so the balance is not a false zero */
    const spotUsd = spot && Array.isArray(spot.balances) ? spot.balances.reduce((a, x) => a + (x && /^(USDC|USDT0|USDH|USDE|USDHL)$/i.test(String(x.coin)) ? (num(x.total) || 0) : 0), 0) : null;
    const perpsBal = av === null ? null : av + (avx || 0);
    return { ok: true, venue: 'hyperliquid', addr, spotUsd, balance: perpsBal !== null && perpsBal > 0 ? perpsBal : (spotUsd > 0 ? spotUsd : perpsBal), balanceFrom: perpsBal !== null && perpsBal > 0 ? 'perps' : (spotUsd > 0 ? 'spot' : 'perps'), openPnl: ps.length && ps.every(p => p.pnl !== null) ? ps.reduce((a, p) => a + p.pnl, 0) : null, positions: ps,
      stats: fills ? fillStats(fills, t) : null, at: t };
  }
  async function pm(addr) {
    const [val, open, closed, act] = await Promise.all([pmGet('/value?user=' + addr).catch(() => null), pmGet('/positions?user=' + addr + '&limit=50').catch(() => null), pmGet('/positions?user=' + addr + '&status=CLOSED&limit=50').catch(() => null), pmGet('/activity?user=' + addr + '&type=TRADE,REDEEM&limit=500').catch(() => null)]);
    if (open === null && val === null) throw new Error('pm unavailable');
    const op = pmRows(open).map(pmRow).filter(x => num(x.size) > 0).map(x => ({ title: clean(x.title, 120), icon: iconUrl(x.icon), outcome: clean(x.outcome, 24), asset: x.asset == null ? null : (String(x.asset).replace(/[^0-9]/g, '').slice(0, 100) || null), size: num(x.size), avg: num(x.avgPrice), cur: num(x.curPrice), value: num(x.currentValue), cost: num(x.initialValue), pnl: num(x.cashPnl), pct: num(x.percentPnl) }));
    const cl = pmRows(closed).map(pmRow).map(x => ({ title: clean(x.title, 120), icon: iconUrl(x.icon), outcome: clean(x.outcome, 24), avg: num(x.avgPrice), pnl: num(x.realizedPnl), at: num(x.timestamp) })).filter(x => x.pnl !== null);
    const vr = pmRows(val); let v = vr.length ? num(vr[0] && vr[0].value) : num(val && val.value), balanceFrom = 'value';
    /* r291 the exchange's own /value answer is missing: use the value of the open positions it returned (labelled as such), never a guess */
    if (v === null && op.length && op.every(p => p.value !== null)) { v = op.reduce((a, p) => a + p.value, 0); balanceFrom = 'positions'; }
    /* r708: every buy, sell and redeem (newest first) so a position on the profile can open its own trades sheet */
    const pk = (...a) => a.find(x => x !== undefined && x !== null);
    const trades = act === null ? null : pmRows(act).map(x => { const ty = String(pk(x.type, '')).toUpperCase(), sd = String(pk(x.side, '')).toUpperCase(), ts = num(pk(x.timestamp, x.created_at));
      return { title: clean(x.title, 120), outcome: clean(x.outcome, 24), side: ty === 'REDEEM' ? 'redeem' : sd === 'SELL' ? 'sell' : sd === 'BUY' ? 'buy' : null, usd: num(pk(x.usdcSize, x.usdc_size)), size: num(x.size), px: num(x.price), at: ts === null ? null : (ts > 1e12 ? Math.floor(ts / 1000) : ts) }; })
      .filter(x => x.side && x.title && x.at).slice(0, 500);
    return { ok: true, venue: 'polymarket', addr, trades, balance: v, balanceFrom, openPnl: op.length && op.every(p => p.pnl !== null) ? op.reduce((a, p) => a + p.pnl, 0) : null, positions: op,
      stats: closed === null ? null : { perfectDay: (() => { const d = new Map(); cl.forEach(x => { if (x.at === null) return; const k = Math.floor((x.at > 1e12 ? x.at / 1000 : x.at) / 86400); const g = d.get(k) || { n: 0, w: 0 }; g.n++; if (x.pnl > 0) g.w++; d.set(k, g); }); return [...d.values()].some(g => g.n >= 3 && g.w === g.n); })(), windowDays: null, trades: cl.length, closes: cl.length, wins: cl.filter(x => x.pnl > 0).length, winRate: cl.length ? cl.filter(x => x.pnl > 0).length / cl.length * 100 : null, realized: cl.length ? cl.reduce((a, x) => a + x.pnl, 0) : null, curve: [], recent: cl.slice().sort((x, y) => (y.at || 0) - (x.at || 0)).slice(0, 50), covers: 'closed positions on record' }, at: now() };
  }
  async function get(addr, venue) {
    if (!ADDR.test(addr || '') || (venue !== 'hl' && venue !== 'pm')) return [400, { ok: false, error: 'bad_request' }];
    const a = addr.toLowerCase(), key = venue + '|' + a, c = cache.get(key), t = now();
    if (c && t - c.at < ttlMs) return [200, c.v];
    if (inflight.has(key)) return inflight.get(key);
    const p = (async () => { try { const v = await (venue === 'hl' ? hl(a) : pm(a)); cache.set(key, { at: now(), v }); if (cache.size > 500) cache.delete(cache.keys().next().value); return [200, v]; }
      catch (e) { return [502, { ok: false, error: 'upstream_unavailable' }]; } finally { inflight.delete(key); } })();
    inflight.set(key, p); return p;
  }
  return { get, _fillStats: fillStats, _positions: positions };
}
