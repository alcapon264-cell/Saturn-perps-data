/* r229 PULSE ACTIVITY-SELECTION POLICY (backend). Decides which trades are public Pulse activity. The browser does not choose by size; it shows what this returns.
 *
 *  RULE 1  an ordinary buy or sell is Pulse activity when its traded value is >= $500 (no maximum). Value = SOL actually paid/received x SOL/USD
 *          (never market cap or token balance).
 *  RULE 2  PROFIT MILESTONES override the size rule: a wallet that put in $5 and is up +$500 appears. Profit is the real PnL of that wallet's position
 *          from Saturn's own FIFO engine (ledger.buildPositions): REALIZED = proceeds of sales minus the cost of the lots they consumed;
 *          UNREALIZED = open lots marked to the latest trade price of the token, clearly labelled as unrealized. The two are never added together.
 *  RULE 3  each milestone level is published once per position (wallet + token + buy cycle) and per kind (realized / unrealized). A price that falls below a
 *          level and crosses it again publishes nothing. Jumping over several levels at once publishes the highest one (a single event, the lower ones are
 *          marked as done). A new buy after the position was closed is a new position with its own milestones.
 *  RULE 4  sells follow RULE 1; a smaller sale that realizes >= $500 qualifies as a realized milestone.
 *  RULE 5  a transaction is one trade per (signature, token, wallet, side); repeated socket messages are dropped.
 *  RULE 6  nothing is invented: unknown USD price, missing token amount, sold-more-than-recorded holdings or received tokens (unknown cost) produce no
 *          milestone for the part that cannot be established. Every trade (also the ones that are not published) is kept in the position state.
 * Pure module: no network, no database, no clock except what the caller passes in. */
import { buildPositions } from './ledger.js';

export const MIN_TRADE_USD = 500;
export const MILESTONES = [500, 1000, 2500, 5000, 10000, 25000, 50000, 100000, 250000, 500000, 1000000];
const EPS = 1e-9;
const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const r2 = v => Math.round(v * 100) / 100;

export function createPulsePolicy({ minTradeUsd = MIN_TRADE_USD, milestones = MILESTONES, maxPositions = 50000, maxSeen = 80000, maxEvents = 160, maxMarks = 20000 } = {}) {
  const LV = [...milestones].sort((a, b) => a - b);
  const seen = new Map();                 /* trade key -> 1, oldest first */
  const S = new Map();                    /* wallet|mint -> position state, least recently touched first */
  const IDX = new Map();                  /* mint -> Set of state keys that hold known-cost tokens */
  const MINTRIG = new Map();              /* mint -> lowest price at which any position there can reach its next unrealized level */
  const MARK = new Map();                 /* mint -> latest trade price (SOL per token) */
  const stats = { in: 0, dup: 0, noUsd: 0, tradeOut: 0, belowMin: 0, msOut: 0, msReal: 0, msUnreal: 0, untracked: 0, positions: 0 };

  const nextIdx = done => { let i = 0; while (i < LV.length && LV[i] <= done) i++; return i < LV.length ? i : -1; };   /* index of the first level above `done` */
  function touch(key) { const st = S.get(key); if (st) { S.delete(key); S.set(key, st); } return st; }
  function drop(key) {
    const st = S.get(key); if (!st) return; S.delete(key);
    const set = IDX.get(st.mint); if (set) { set.delete(key); if (!set.size) { IDX.delete(st.mint); MINTRIG.delete(st.mint); } }
  }
  function positionOf(st, mark) {
    const ps = buildPositions(st.evs, { marks: { [st.mint]: mark } });
    return ps.length ? ps.sort((a, b) => (b.openedAt || 0) - (a.openedAt || 0) || b.cycle - a.cycle)[0] : null;
  }
  /* the price (SOL per token) at which this open position's unrealized profit reaches its next level */
  function setTrig(key, st, pos, solUsd) {
    st.trig = null;
    if (pos && pos.status === 'open' && solUsd > 0) {
      const kq = pos.remainingQty - pos.unknownRemainingQty, kc = pos.remainingCost, i = nextIdx(st.doneU);
      if (kq > 0 && kc >= 0 && i >= 0) st.trig = (kc + LV[i] / solUsd) / kq;
    }
    let set = IDX.get(st.mint);
    if (st.trig != null) { if (!set) IDX.set(st.mint, set = new Set()); set.add(key); const m = MINTRIG.get(st.mint); if (m == null || st.trig < m) MINTRIG.set(st.mint, st.trig); }
    else if (set) { set.delete(key); if (!set.size) { IDX.delete(st.mint); MINTRIG.delete(st.mint); } }
  }
  function milestoneEvent(base, st, pos, kind, level, profitSol, solUsd) {
    stats.msOut++; kind === 'realized' ? stats.msReal++ : stats.msUnreal++;
    const costSol = kind === 'realized' ? pos.realizedCostBasis : pos.remainingCost;
    return { kind: 'milestone', ms: kind, level, profitUsd: r2(profitSol * solUsd), profitSol: +profitSol.toFixed(6), costUsd: r2(costSol * solUsd), pct: costSol > 0 ? +(profitSol / costSol * 100).toFixed(1) : null,
      pos: 'sol|' + st.wallet + '|' + st.mint + '|' + st.cycle, mint: st.mint, w: st.wallet, sig: base.sig, at: base.at, solUsd };
  }

  function ingest(t) {
    stats.in++;
    if (!t || typeof t.sig !== 'string' || typeof t.mint !== 'string' || (t.side !== 'buy' && t.side !== 'sell')) return { dup: false, events: [], skip: 'invalid' };
    const sol = num(t.sol), tok = num(t.tok), solUsd = num(t.solUsd) > 0 ? t.solUsd : null, wallet = typeof t.w === 'string' && t.w ? t.w : null;
    const dk = t.sig + '|' + t.mint + '|' + (wallet || '') + '|' + t.side;
    if (seen.has(dk)) { stats.dup++; return { dup: true, events: [] }; }
    seen.set(dk, 1); if (seen.size > maxSeen) seen.delete(seen.keys().next().value);
    if (!(sol > 0)) return { dup: false, events: [], skip: 'no_sol' };
    const events = [], at = Number(t.at) > 0 ? Number(t.at) : 0;
    const usd = solUsd ? sol * solUsd : null;
    /* RULE 1 / 4: ordinary trades by traded value */
    if (usd == null) stats.noUsd++;
    else if (usd + EPS >= minTradeUsd) { stats.tradeOut++; events.push({ kind: 'trade', usd: r2(usd), solUsd, side: t.side, mint: t.mint, w: wallet, sig: t.sig, sol, tok: tok || null, at }); }
    else stats.belowMin++;
    /* the trade price marks every open position of that token (a $5 trade is as real as a $5,000 one) */
    const mark = sol > 0 && tok > 0 ? sol / tok : null;
    if (mark) { MARK.delete(t.mint); MARK.set(t.mint, mark); if (MARK.size > maxMarks) MARK.delete(MARK.keys().next().value); }
    if (!wallet || !(tok > 0)) { stats.untracked++; return { dup: false, events }; }
    /* position state: every trade is recorded here whether or not it is published */
    const key = wallet + '|' + t.mint; let st = touch(key);
    if (st && t.side === 'sell' && !st.evs.some(e => e.kind === 'buy')) { stats.untracked++; return { dup: false, events }; }   /* nothing bought here: its cost is unknown */
    if (!st) { if (t.side === 'sell') { stats.untracked++; return { dup: false, events }; }                 /* a sale of tokens never seen bought here has no known cost: nothing to track */
      st = { wallet, mint: t.mint, evs: [], cycle: 1, doneR: 0, doneU: 0, trig: null, frozen: false }; S.set(key, st); stats.positions++;
      if (S.size > maxPositions) drop(S.keys().next().value); }
    if (!st.frozen) {
      if (st.evs.length >= maxEvents) st.frozen = true;                                                        /* absurdly long cycle: stop tracking instead of guessing */
      else st.evs.push({ id: t.sig + ':' + t.mint + ':' + t.side, chain: 'sol', wallet, asset: t.mint, kind: t.side, qty: tok, sol, fee: 0, time: at || Math.floor(Date.now() / 1000), sig: t.sig });
    }
    if (st.frozen) { setTrig(key, st, null, solUsd); }
    else if (solUsd) {
      const pos = positionOf(st, mark);
      if (pos) {
        /* REALIZED milestone (RULE 2/3/4): from sales, known-cost part only */
        if (t.side === 'sell' && pos.realized > 0) {
          const profitUsd = pos.realized * solUsd, i = nextIdx(st.doneR); let hit = -1;
          for (let k = i; k >= 0 && k < LV.length && profitUsd + EPS >= LV[k]; k++) hit = k;
          if (hit >= 0) { events.push(milestoneEvent(t, st, pos, 'realized', LV[hit], pos.realized, solUsd)); st.doneR = LV[hit]; }
        }
        if (pos.status === 'closed') { drop(key); st.evs = []; st.cycle++; st.doneR = 0; st.doneU = 0; st.trig = null; S.set(key, st); }
        else setTrig(key, st, pos, solUsd);
      }
    } else { st.trig = null; }
    /* UNREALIZED milestones of every open position of this token, only when the price reached the lowest trigger (O(1) otherwise) */
    const lo = MINTRIG.get(t.mint);
    if (mark && solUsd && lo != null && mark + 1e-18 >= lo) {
      const set = IDX.get(t.mint);
      if (set) for (const k of [...set]) {
        const p = S.get(k); if (!p || p.frozen || p.trig == null || mark + 1e-18 < p.trig) continue;
        const pos = positionOf(p, mark); if (!pos || pos.status !== 'open' || !(pos.unrealized > 0)) { setTrig(k, p, pos, solUsd); continue; }
        const profitUsd = pos.unrealized * solUsd, i = nextIdx(p.doneU); let hit = -1;
        for (let q = i; q >= 0 && q < LV.length && profitUsd + EPS >= LV[q]; q++) hit = q;
        if (hit >= 0) { events.push(milestoneEvent({ sig: t.sig, at }, p, pos, 'unrealized', LV[hit], pos.unrealized, solUsd)); p.doneU = LV[hit]; }
        setTrig(k, p, pos, solUsd);
      }
      /* recompute the lowest trigger of the token */
      let m = null; for (const k of IDX.get(t.mint) || []) { const p = S.get(k); if (p && p.trig != null && (m == null || p.trig < m)) m = p.trig; }
      if (m == null) MINTRIG.delete(t.mint); else MINTRIG.set(t.mint, m);
    }
    return { dup: false, events };
  }
  return { ingest, stats: () => ({ ...stats, tracked: S.size, seen: seen.size, mints: IDX.size }), _state: () => ({ S, IDX, MINTRIG }) };
}
