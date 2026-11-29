/* Perpetual position events from exchange fills (Hyperliquid userFills schema).
 *   side           execution side: 'B' (buy) / 'A' (sell). It is NEVER used on its own to name a position event.
 *   startPosition  signed position size BEFORE the fill (long > 0, short < 0)
 *   sz, px         filled quantity and price;  dir  the exchange's own action text;  closedPnl  realized P&L of the closing part;  fee
 * The action shown to people comes from the signed position before and after the fill(s) of one order/transaction:
 *   0 -> +/-          Open Long / Open Short
 *   same side, bigger Add Long / Add Short        same side, smaller  Reduce Long / Reduce Short
 *   -> 0              Close Long / Close Short    sign change         Long > Short / Short > Long  (a reversal)
 * Anything that does not add up (missing startPosition, a provider dir that contradicts the sizes) is not classified: null. */
export const ACTS = Object.freeze(['Open Long', 'Add Long', 'Reduce Long', 'Close Long', 'Open Short', 'Add Short', 'Reduce Short', 'Close Short', 'Long > Short', 'Short > Long']);
const ACT_SET = new Set(ACTS);
export const isAct = a => ACT_SET.has(a);
const num = v => { if (v === null || v === undefined || v === '') return null; const n = Number(v); return Number.isFinite(n) ? n : null; };
const EPS = 1e-9;

export function classifyFills(fills) {
  if (!Array.isArray(fills) || !fills.length) return null;
  const fs = fills.map(f => ({ side: f && f.side, sz: num(f && f.sz), px: num(f && f.px), start: num(f && f.startPosition), dir: typeof (f && f.dir) === 'string' ? f.dir : '', pnl: num(f && f.closedPnl), fee: num(f && f.fee) || 0, tid: num(f && f.tid), time: num(f && f.time) }));
  if (fs.some(f => !(f.sz > 0) || !(f.px > 0) || (f.side !== 'B' && f.side !== 'A') || f.start === null)) return null;
  fs.sort((a, b) => (a.tid != null && b.tid != null ? a.tid - b.tid : (a.time || 0) - (b.time || 0)));
  let pos = fs[0].start; const start = pos;
  for (const f of fs) { if (Math.abs(f.start - pos) > Math.max(EPS, Math.abs(pos) * 1e-6)) return null; pos += f.side === 'B' ? f.sz : -f.sz; }   /* the fills must chain from one position to the next */
  const end = Math.abs(pos) < Math.max(EPS, Math.abs(start) * 1e-9) ? 0 : pos, sz = fs.reduce((a, f) => a + f.sz, 0), px = fs.reduce((a, f) => a + f.sz * f.px, 0) / sz;
  const fee = fs.reduce((a, f) => a + f.fee, 0), pnls = fs.map(f => f.pnl).filter(v => v !== null), gross = pnls.length ? pnls.reduce((a, v) => a + v, 0) : null;
  const S = v => (v > 0 ? 'Long' : 'Short');
  let act, dir, closing = false;
  if (Math.abs(start) < EPS) { if (end === 0) return null; act = 'Open ' + S(end); dir = act; }
  else if (end === 0) { act = 'Close ' + S(start); dir = act; closing = true; }
  else if ((start > 0) === (end > 0)) { if (Math.abs(end) > Math.abs(start)) { act = 'Add ' + S(end); dir = 'Open ' + S(end) } else { act = 'Reduce ' + S(start); dir = 'Close ' + S(start); closing = true } }
  else { act = S(start) + ' > ' + S(end); dir = 'Close ' + S(start); closing = true }
  /* the exchange's own text must not contradict the sizes */
  const pd = fs.map(f => f.dir).find(d => d);
  if (pd) { const m = /^(Open|Close) (Long|Short)$/.exec(pd);
    if (m && ((m[1] === 'Open') === closing || m[2] !== (closing ? S(start) : S(end)))) return null;
    if (!m && !/^(Long > Short|Short > Long)$/.test(pd)) return null;
    if (!m && act !== pd) return null; }
  const side = closing ? S(start) : S(end), sg = side === 'Long' ? 1 : -1;
  const entryPx = closing && gross !== null ? px - sg * gross / sz : null;     /* average entry of the part that was closed */
  return { act, dir, side, start, end, sz, px, fee, closing, closedPnl: closing ? gross : null, net: closing && gross !== null ? gross - fee : null, entryPx };
}

/* Open position, linear contract: Long (mark - entry) x size, Short (entry - mark) x size; szi is signed, so one formula covers both.
 * funding = funding paid since the position opened (positive = paid); the net figure subtracts it. Opening fees of earlier fills are not in the fill being shown. */
export function unrealized({ szi, entryPx, mark, funding = 0 }) {
  szi = num(szi); entryPx = num(entryPx); mark = num(mark); funding = num(funding) || 0;
  if (szi === null || !(entryPx > 0) || !(mark > 0) || Math.abs(szi) < EPS) return null;
  const gross = (mark - entryPx) * szi, usd = gross - funding, cost = Math.abs(szi) * entryPx;
  return { usd, gross, funding, pct: cost > 0 ? usd / cost * 100 : null, cost, now: mark };
}
