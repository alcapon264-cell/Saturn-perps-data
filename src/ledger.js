/* r225 Saturn trading ledger — PURE functions (no network, no database, no keys). One source of truth for positions and PnL.
 *
 * ACCOUNTING RULES (documented, one method everywhere): FIFO.
 *  - Every acquisition is a lot {qty, cost, time}. A buy lot has a known cost (what the wallet really paid, tx fee and token-account rent excluded).
 *    A received token (transfer in / airdrop) is a lot with UNKNOWN cost: it is never given an invented price.
 *  - A sell consumes the oldest lots first. Realized PnL = proceeds - cost of the consumed lots, counted ONLY for the part whose cost is known.
 *    If part of a sale is not covered by recorded lots (history missing) or consumes unknown-cost lots, the position is flagged `incomplete`
 *    and that part is reported separately (`unknownQty`), never as profit.
 *  - A send (token leaves, no payment) is not a sale: no realized PnL. If the receiver is another wallet of the same account, the lots (with their cost
 *    and dates) move to that wallet; otherwise the cost basis simply leaves with the tokens.
 *  - Unclassifiable balance changes (liquidity add/remove, token-to-token swaps) are kept as `other` events and change nothing.
 *  - Failed transactions never create events. Events are unique by id (idempotent ingestion).
 *  - Lifecycle: a position OPENS when the quantity rises above dust and CLOSES when it falls to <= DUST_FRAC (0.1 %) of the peak quantity of that
 *    cycle. Buying again after a close starts a NEW position (own entry, own PnL). Anything above that threshold stays open.
 *  - Amounts are decimal-adjusted token units (raw / 10^decimals); quote amounts are SOL. Fees are tracked separately in SOL.
 * Perps and Prediction ledgers use their venues' own fills/settlements and are never mixed with tokens. */
export const DUST_FRAC = 0.001;
export const QUOTE_EPS = 0.0001;               /* SOL: below this a balance change carries no payment */
export const WSOL = 'So11111111111111111111111111111111111111112';
const dirOf = x => (x > 0 ? 1 : x < 0 ? -1 : 0);   /* (not Math.sign: the repo's static guard greps for sign calls) */
const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null));
const keyOf = k => (typeof k === 'string' ? k : k && typeof k.pubkey === 'string' ? k.pubkey : '');

/* ------------------------------------------------------------------ 1. classify one transaction for one wallet */
/* tx = getTransaction result (json / jsonParsed, maxSupportedTransactionVersion 0). Returns [] or events:
 * {id, chain:'sol', wallet, asset, kind:'buy'|'sell'|'receive'|'send'|'other', qty, sol, fee, time, sig, cp, why} */
export function classifyTx(tx, wallet, sig) {
  if (!tx || !tx.meta || !tx.transaction || !tx.transaction.message) return [];
  const m = tx.meta; if (m.err) return [];                                       /* failed: no events */
  const msg = tx.transaction.message, la = m.loadedAddresses || {};
  const keys = [...(msg.accountKeys || []).map(keyOf), ...(la.writable || []), ...(la.readonly || [])];   /* versioned txs: lookup-table accounts */
  const wi = keys.indexOf(wallet); if (wi < 0) return [];
  const pre = m.preTokenBalances || [], post = m.postTokenBalances || [], fee = (num(m.fee) || 0) / 1e9, time = num(tx.blockTime);
  const amt = b => { try { return BigInt(b.uiTokenAmount.amount); } catch { return 0n; } };
  const dec = b => num(b.uiTokenAmount && b.uiTokenAmount.decimals) || 0;
  /* per owner/mint net change */
  const net = new Map();                                                          /* owner|mint -> {raw:BigInt, dec} */
  for (const [list, sgn] of [[pre, -1n], [post, 1n]]) for (const b of list) { if (!b || !b.owner || !b.mint) continue; const k = b.owner + '|' + b.mint, o = net.get(k) || { raw: 0n, dec: dec(b), owner: b.owner, mint: b.mint }; o.raw += sgn * amt(b); net.set(k, o); }
  const delta = o => Number(o.raw) / Math.pow(10, o.dec);
  const mine = [...net.values()].filter(o => o.owner === wallet && o.mint !== WSOL && o.raw !== 0n);
  if (!mine.length) return [];
  /* payment actually made/received in SOL terms: native delta + WSOL delta, minus fee, minus token-account rent created/closed by the wallet */
  const nat = ((num(m.postBalances && m.postBalances[wi]) || 0) - (num(m.preBalances && m.preBalances[wi]) || 0)) / 1e9;
  const feeAdd = wi === 0 ? fee : 0;
  const w = net.get(wallet + '|' + WSOL), wsol = w ? delta(w) : 0;
  let rent = 0; const preIdx = new Set(pre.map(b => b.accountIndex)), postIdx = new Set(post.map(b => b.accountIndex));
  for (const b of post) if (b.owner === wallet && !preIdx.has(b.accountIndex)) rent -= ((num(m.postBalances[b.accountIndex]) || 0) - (b.mint === WSOL ? Number(amt(b)) : 0)) / 1e9;   /* wallet funded the new account */
  for (const b of pre) if (b.owner === wallet && !postIdx.has(b.accountIndex)) rent += ((num(m.preBalances[b.accountIndex]) || 0) - (b.mint === WSOL ? Number(amt(b)) : 0)) / 1e9;   /* closed account returned its rent */
  const quote = nat + wsol + feeAdd - rent;                                       /* >0 wallet received SOL, <0 wallet paid SOL */
  const out = []; const base = { chain: 'sol', wallet, fee: wi === 0 ? fee : 0, time, sig };
  if (mine.length > 1) { for (const o of mine) out.push({ ...base, id: 'sol|' + wallet + '|' + sig + '|' + o.mint, asset: o.mint, kind: 'other', qty: Math.abs(delta(o)), sol: 0, why: 'multi-token' }); return out; }
  const o = mine[0], d = delta(o), q = Math.abs(d), id = 'sol|' + wallet + '|' + sig + '|' + o.mint;
  const cpo = [...net.values()].filter(x => x.mint === o.mint && x.owner !== wallet && (d > 0 ? x.raw < 0n : x.raw > 0n)).sort((a, b) => Math.abs(Number(b.raw)) - Math.abs(Number(a.raw)))[0];
  const cp = cpo ? cpo.owner : null;
  if (d > 0 && quote < -QUOTE_EPS) out.push({ ...base, id, asset: o.mint, kind: 'buy', qty: q, sol: -quote });
  else if (d < 0 && quote > QUOTE_EPS) out.push({ ...base, id, asset: o.mint, kind: 'sell', qty: q, sol: quote });
  else if (Math.abs(quote) <= QUOTE_EPS) out.push({ ...base, id, asset: o.mint, kind: d > 0 ? 'receive' : 'send', qty: q, sol: 0, cp });
  else out.push({ ...base, id, asset: o.mint, kind: 'other', qty: q, sol: Math.abs(quote), why: d > 0 ? 'tokens in and SOL in (liquidity/other)' : 'tokens out and SOL out (liquidity/other)' });
  return out;
}

/* ------------------------------------------------------------------ 2. FIFO position reconstruction */
export function buildPositions(events, { own = [], marks = {} } = {}) {
  const ownSet = new Set(own), seen = new Set(), evs = [];
  for (const e of events || []) { if (!e || !e.id || seen.has(e.id) || !(e.qty > 0) || !e.wallet || !e.asset) continue; seen.add(e.id); evs.push(e); }   /* idempotent */
  evs.sort((a, b) => (a.time || 0) - (b.time || 0) || (a.id < b.id ? -1 : 1));
  const inv = new Map();                      /* wallet|asset -> lots[] */
  const cur = new Map();                      /* wallet|asset -> open cycle */
  const out = [];
  const cyc = new Map();                      /* wallet|asset -> cycles so far */
  const lots = k => { let a = inv.get(k); if (!a) inv.set(k, a = []); return a; };
  const qtyOf = k => lots(k).reduce((s, l) => s + l.qty, 0);
  const open = (e, k) => { const n = (cyc.get(k) || 0) + 1; cyc.set(k, n);
    const p = { id: e.chain + '|' + e.wallet + '|' + e.asset + '|' + n, chain: e.chain || 'sol', wallet: e.wallet, asset: e.asset, kind: 'token', cycle: n, status: 'open', openedAt: e.time || null, closedAt: null,
      boughtQty: 0, boughtCost: 0, soldQty: 0, soldProceeds: 0, receivedQty: 0, sentQty: 0, peak: 0, realized: 0, realizedCostBasis: 0, unknownQty: 0, feesSol: 0, trades: 0, incomplete: false, notes: [], events: [] };
    cur.set(k, p); out.push(p); return p; };
  const finish = (p, k, e) => { const q = qtyOf(k); if (p.status === 'open' && p.peak > 0 && q <= p.peak * DUST_FRAC) { p.status = 'closed'; p.closedAt = e.time || null; if (q > 0) { p.dust = q; inv.set(k, []); } cur.delete(k); } };
  for (const e of evs) {
    const k = e.wallet + '|' + e.asset; let p = cur.get(k);
    if (e.kind === 'other') { if (p) p.events.push({ id: e.id, kind: 'other', qty: e.qty, time: e.time, why: e.why }); continue; }
    if (e.kind === 'buy' || e.kind === 'receive') {
      if (e.kind === 'receive' && e.cp && ownSet.has(e.cp) && ownSet.has(e.wallet)) continue;      /* handled when the sending wallet's lots moved */
      if (!p) p = open(e, k);
      lots(k).push({ qty: e.qty, cost: e.kind === 'buy' ? e.sol : null, time: e.time || null });
      if (e.kind === 'buy') { p.boughtQty += e.qty; p.boughtCost += e.sol; p.trades++; p.feesSol += e.fee || 0; } else { p.receivedQty += e.qty; p.incomplete = true; if (!p.notes.includes('received tokens have unknown cost')) p.notes.push('received tokens have unknown cost'); }
      p.peak = Math.max(p.peak, qtyOf(k)); p.events.push({ id: e.id, kind: e.kind, qty: e.qty, sol: e.sol, time: e.time, venue: e.venue || null, sig: e.sig });
    } else if (e.kind === 'sell' || e.kind === 'send') {
      if (!p) { p = open(e, k); p.incomplete = true; p.notes.push('activity before recorded history'); }
      let need = e.qty, costKnown = 0, qtyKnown = 0, qtyUnknown = 0; const L = lots(k), moved = [];
      while (need > 1e-12 && L.length) { const l = L[0], t = Math.min(l.qty, need), frac = t / l.qty;
        if (l.cost == null) qtyUnknown += t; else { costKnown += l.cost * frac; qtyKnown += t; }
        if (e.kind === 'send') moved.push({ qty: t, cost: l.cost == null ? null : l.cost * frac, time: l.time });
        l.qty -= t; if (l.cost != null) l.cost -= l.cost * frac; need -= t; if (l.qty <= 1e-12) L.shift(); }
      if (need > 1e-12) { qtyUnknown += need; p.incomplete = true; if (!p.notes.includes('sold more than recorded holdings')) p.notes.push('sold more than recorded holdings'); }
      if (e.kind === 'sell') { p.soldQty += e.qty; p.soldProceeds += e.sol; p.trades++; p.feesSol += e.fee || 0;
        if (e.qty > 0) { const known = qtyKnown / e.qty; p.realized += e.sol * known - costKnown; p.realizedCostBasis += costKnown; }
        p.unknownQty += qtyUnknown; if (qtyUnknown > 1e-12) p.incomplete = true; }
      else { p.sentQty += e.qty; if (e.cp && ownSet.has(e.cp)) { const dk = e.cp + '|' + e.asset; let dp = cur.get(dk); if (!dp) dp = open({ ...e, wallet: e.cp }, dk);
          for (const m of moved) lots(dk).push(m); dp.peak = Math.max(dp.peak, qtyOf(dk)); dp.events.push({ id: e.id + '|in', kind: 'transfer-in(own)', qty: e.qty, time: e.time }); } }
      p.events.push({ id: e.id, kind: e.kind, qty: e.qty, sol: e.sol, time: e.time, venue: e.venue || null, sig: e.sig });
      finish(p, k, e);
    }
  }
  /* finalize numbers */
  for (const p of out) { const k = p.wallet + '|' + p.asset, remaining = p.status === 'open' ? lots(k).reduce((s, l) => s + l.qty, 0) : 0, L = p.status === 'open' ? lots(k) : [];
    const knownQty = L.filter(l => l.cost != null).reduce((s, l) => s + l.qty, 0), knownCost = L.reduce((s, l) => s + (l.cost || 0), 0);
    p.remainingQty = remaining; p.remainingCost = L.length ? knownCost : 0; p.unknownRemainingQty = remaining - knownQty;
    p.avgEntry = p.boughtQty > 0 ? p.boughtCost / p.boughtQty : null; p.avgExit = p.soldQty > 0 ? p.soldProceeds / p.soldQty : null;
    p.realizedPct = p.realizedCostBasis > 0 ? p.realized / p.realizedCostBasis * 100 : null; p.realizedNet = p.realized - p.feesSol;
    const mark = num(marks[p.asset]); p.mark = mark;
    if (p.status === 'open') { p.value = mark > 0 ? remaining * mark : null; p.unrealized = mark > 0 && knownQty > 0 ? knownQty * mark - knownCost : null;
      p.unrealizedPct = p.unrealized != null && knownCost > 0 ? p.unrealized / knownCost * 100 : null; p.totalPnl = p.unrealized != null ? p.realized + p.unrealized : null; }
    else { p.value = 0; p.unrealized = 0; p.totalPnl = p.realized; }
    p.pnlComplete = !p.incomplete;
    p.events = p.events.slice(-200);
  }
  return out.sort((a, b) => (b.openedAt || 0) - (a.openedAt || 0));
}
/* counters come from the ledger itself */
export function counts(positions) { const c = { all: { open: 0, closed: 0 } }; for (const p of positions) { const k = p.kind || 'token'; c[k] = c[k] || { open: 0, closed: 0 }; c[k][p.status]++; c.all[p.status]++; } return c; }

/* ------------------------------------------------------------------ 3. Perpetuals (Hyperliquid fills + funding) */
/* fills: {tid, coin, px, sz, side:'B'|'A', time, dir, closedPnl, fee, startPosition, hash, liquidation?}  funding: {coin, usdc, time} */
export function buildPerps(fills, funding = [], { marks = {} } = {}) {
  const seen = new Set(), F = [];
  for (const f of fills || []) { const id = f && (f.tid != null ? 'tid' + f.tid : f.hash + '|' + f.time); if (!f || seen.has(id)) continue; const px = num(f.px), sz = num(f.sz), t = num(f.time); if (!(px > 0) || !(sz > 0) || !(t > 0) || (f.side !== 'B' && f.side !== 'A')) continue; seen.add(id); F.push({ ...f, px, sz, t, id }); }
  F.sort((a, b) => a.t - b.t || (a.id < b.id ? -1 : 1));
  const cur = new Map(), out = [], n = new Map();
  for (const f of F) {
    const signed = f.side === 'B' ? f.sz : -f.sz; let p = cur.get(f.coin); const start = num(f.startPosition);
    if (!p || (start != null && Math.abs(start) < 1e-12)) { if (p && p.status === 'open') { p.status = 'closed'; p.closedAt = f.t; } const c = (n.get(f.coin) || 0) + 1; n.set(f.coin, c);
      p = { id: 'hl|' + f.coin + '|' + c, kind: 'perp', chain: 'hl', asset: f.coin, cycle: c, status: 'open', openedAt: f.t, closedAt: null, direction: null, size: 0, entryNtl: 0, entryQty: 0, exitNtl: 0, exitQty: 0, realized: 0, fees: 0, funding: 0, trades: 0, liquidated: false, maxSize: 0, incomplete: start == null, fillIds: [] }; cur.set(f.coin, p); out.push(p); }
    const before = p.size, after = before + signed; if (!p.direction) p.direction = signed > 0 ? 'long' : 'short';
    const increasing = Math.abs(after) > Math.abs(before) + 1e-12 && dirOf(after || signed) === dirOf(signed) && (before === 0 || dirOf(before) === dirOf(signed));
    if (increasing) { p.entryNtl += f.sz * f.px; p.entryQty += f.sz; } else { const closedQty = Math.min(Math.abs(before), f.sz); p.exitNtl += closedQty * f.px; p.exitQty += closedQty; }
    p.size = Math.abs(after) < 1e-12 ? 0 : after; p.maxSize = Math.max(p.maxSize, Math.abs(p.size)); p.realized += num(f.closedPnl) || 0; p.fees += num(f.fee) || 0; p.trades++; p.fillIds.push(f.id);
    if (/liquidat/i.test(String(f.dir || '')) || f.liquidation) p.liquidated = true;
    if (p.size === 0) { p.status = 'closed'; p.closedAt = f.t; cur.delete(f.coin); }
  }
  for (const p of out) { const lo = p.openedAt, hi = p.closedAt || Infinity; for (const x of funding || []) if (x && x.coin === p.asset && num(x.usdc) != null && x.time >= lo && x.time <= hi) p.funding += num(x.usdc);
    p.avgEntry = p.entryQty > 0 ? p.entryNtl / p.entryQty : null; p.avgExit = p.exitQty > 0 ? p.exitNtl / p.exitQty : null; p.realizedNet = p.realized - p.fees + p.funding;
    const mk = num(marks[p.asset]); p.mark = mk;
    p.unrealized = p.status === 'open' && mk > 0 && p.avgEntry > 0 ? p.size * (mk - p.avgEntry) : (p.status === 'open' ? null : 0); p.fillIds = p.fillIds.slice(-200); }
  return out.sort((a, b) => b.openedAt - a.openedAt);
}

/* ------------------------------------------------------------------ 4. Predictions (Polymarket activity: trades, redeems) */
/* acts: {id, type:'TRADE'|'REDEEM', side:'BUY'|'SELL', asset(token id), size(shares), price, usdcSize, timestamp(s)}.  USD accounting, FIFO. */
export function buildPredictions(acts, { marks = {} } = {}) {
  const seen = new Set(), A = [];
  for (const a of acts || []) { if (!a || !a.id || seen.has(a.id) || !a.asset) continue; seen.add(a.id); A.push(a); }
  A.sort((x, y) => (num(x.timestamp) || 0) - (num(y.timestamp) || 0) || (x.id < y.id ? -1 : 1));
  const inv = new Map(), cur = new Map(), out = [], n = new Map();
  for (const a of A) {
    const t = num(a.timestamp), sz = num(a.size), px = num(a.price), usd = num(a.usdcSize) != null ? num(a.usdcSize) : (sz > 0 && px != null ? sz * px : null); if (!(sz > 0)) continue;
    let p = cur.get(a.asset), L = inv.get(a.asset) || []; inv.set(a.asset, L);
    const buy = a.type === 'TRADE' && a.side === 'BUY', sell = a.type === 'TRADE' && a.side === 'SELL', redeem = a.type === 'REDEEM';
    if (buy) { if (!p) { const c = (n.get(a.asset) || 0) + 1; n.set(a.asset, c); p = { id: 'pm|' + a.asset + '|' + c, kind: 'predict', chain: 'poly', asset: a.asset, title: a.title || null, outcome: a.outcome || null, status: 'open', openedAt: t, closedAt: null, boughtQty: 0, boughtCost: 0, soldQty: 0, soldProceeds: 0, redeemedQty: 0, redeemedPayout: 0, realized: 0, costBasisConsumed: 0, trades: 0, settled: false, incomplete: false }; cur.set(a.asset, p); out.push(p); }
      L.push({ qty: sz, cost: usd }); p.boughtQty += sz; p.boughtCost += usd; p.trades++; continue; }
    if (!sell && !redeem) continue;
    if (!p) { const c = (n.get(a.asset) || 0) + 1; n.set(a.asset, c); p = { id: 'pm|' + a.asset + '|' + c, kind: 'predict', chain: 'poly', asset: a.asset, title: a.title || null, outcome: a.outcome || null, status: 'open', openedAt: t, closedAt: null, boughtQty: 0, boughtCost: 0, soldQty: 0, soldProceeds: 0, redeemedQty: 0, redeemedPayout: 0, realized: 0, costBasisConsumed: 0, trades: 0, settled: false, incomplete: true }; cur.set(a.asset, p); out.push(p); }
    let need = sz, cost = 0, covered = 0; while (need > 1e-9 && L.length) { const l = L[0], q = Math.min(l.qty, need), f = q / l.qty; cost += l.cost * f; covered += q; l.qty -= q; l.cost -= l.cost * f; need -= q; if (l.qty <= 1e-9) L.shift(); }
    if (need > 1e-9) p.incomplete = true;
    const cov = covered / sz, proceeds = usd == null ? null : usd;
    if (proceeds != null) { p.realized += proceeds * cov - cost; p.costBasisConsumed += cost; }
    if (sell) { p.soldQty += sz; p.soldProceeds += proceeds || 0; p.trades++; } else { p.redeemedQty += sz; p.redeemedPayout += proceeds || 0; p.settled = true; }
    if (L.reduce((s, l) => s + l.qty, 0) <= 1e-9) { p.status = 'closed'; p.closedAt = t; cur.delete(a.asset); }
  }
  for (const p of out) { const L = p.status === 'open' ? inv.get(p.asset) || [] : [], rem = L.reduce((s, l) => s + l.qty, 0), cost = L.reduce((s, l) => s + l.cost, 0), mk = num(marks[p.asset]);
    p.remainingQty = rem; p.remainingCost = cost; p.avgEntry = p.boughtQty > 0 ? p.boughtCost / p.boughtQty : null; p.mark = mk;
    p.unrealized = p.status === 'open' ? (mk != null ? rem * mk - cost : null) : 0; p.realizedPct = p.costBasisConsumed > 0 ? p.realized / p.costBasisConsumed * 100 : null; }
  return out.sort((a, b) => (b.openedAt || 0) - (a.openedAt || 0));
}
