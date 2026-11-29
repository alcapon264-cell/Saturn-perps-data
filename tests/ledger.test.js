// r225 ledger tests. Transactions are SYNTHETIC but use the exact getTransaction field layout; every expected number is worked out by hand in the comment next to it.
import test from 'node:test'; import assert from 'node:assert/strict';
import { classifyTx, buildPositions, buildPerps, buildPredictions, counts, WSOL } from '../src/ledger.js';
const W = 'WaLLetAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1', W2 = 'WaLLetBbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb2', X = 'XUserCccccccccccccccccccccccccccccccccccc3', M = 'MintAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1', M2 = 'MintBbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb2', POOL = 'PooL1111111111111111111111111111111111111111';
const L = 1e9, RENT = 2039280;
const tb = (idx, owner, mint, raw, dec = 6) => ({ accountIndex: idx, owner, mint, uiTokenAmount: { amount: String(raw), decimals: dec } });
/* wallet is key 0 (fee payer); key1 = wallet's token account; key2 = pool */
function tx({ err = null, fee = 5000, pre = [10 * L, 0, 0], post, preTok = [], postTok = [], keys = [W, 'ata', POOL], time = 1000, loaded } = {}) {
  return { blockTime: time, meta: { err, fee, preBalances: pre, postBalances: post, preTokenBalances: preTok, postTokenBalances: postTok, ...(loaded ? { loadedAddresses: loaded } : {}) }, transaction: { message: { accountKeys: keys } } };
}
const ev = (kind, qty, sol, time, o = {}) => ({ id: o.id || kind + time + qty, chain: 'sol', wallet: o.wallet || W, asset: o.asset || M, kind, qty, sol, fee: 0, time, ...o });

test('classify: real buy excludes tx fee and the token-account rent (1 SOL swap + 0.00203928 rent + 0.000005 fee leaves the wallet)', () => {
  const t = tx({ pre: [10 * L, 0, 0], post: [10 * L - 1 * L - RENT - 5000, RENT, 1 * L], postTok: [tb(1, W, M, 5_000_000)] });
  const [e] = classifyTx(t, W, 'S1'); assert.equal(e.kind, 'buy'); assert.ok(Math.abs(e.sol - 1) < 1e-9, 'paid exactly 1 SOL'); assert.equal(e.qty, 5); assert.equal(e.fee, 0.000005);
});
test('classify: real sell excludes the rent refunded when the token account closes', () => {
  const t = tx({ pre: [1 * L, RENT, 5 * L], post: [1 * L + 2 * L + RENT - 5000, 0, 3 * L], preTok: [tb(1, W, M, 5_000_000)], postTok: [] });
  const [e] = classifyTx(t, W, 'S2'); assert.equal(e.kind, 'sell'); assert.ok(Math.abs(e.sol - 2) < 1e-9, 'sold for exactly 2 SOL'); assert.equal(e.qty, 5);
});
test('classify: transfer in is a receive (unknown cost), transfer out a send, neither a trade', () => {
  const tin = tx({ keys: [X, 'ataX', W, 'ata'], pre: [5 * L, 0, 1 * L, 0], post: [5 * L - 5000, 0, 1 * L, 0], preTok: [tb(1, X, M, 9_000_000)], postTok: [tb(1, X, M, 4_000_000), tb(3, W, M, 5_000_000)] });
  const [a] = classifyTx(tin, W, 'S3'); assert.equal(a.kind, 'receive'); assert.equal(a.cp, X); assert.equal(a.sol, 0);
  const tout = tx({ keys: [W, 'ata', X, 'ataX'], pre: [1 * L, RENT, 1 * L, 0], post: [1 * L - 5000, RENT, 1 * L, 0], preTok: [tb(1, W, M, 5_000_000)], postTok: [tb(1, W, M, 1_000_000), tb(3, X, M, 4_000_000)] });
  const [b] = classifyTx(tout, W, 'S4'); assert.equal(b.kind, 'send'); assert.equal(b.qty, 4); assert.equal(b.cp, X);
});
test('classify: closing the token account by sending ALL tokens away is NOT a sell (rent refund only)', () => {
  const t = tx({ keys: [W, 'ata', X, 'ataX'], pre: [1 * L, RENT, 1 * L, 0], post: [1 * L + RENT - 5000, 0, 1 * L, 0], preTok: [tb(1, W, M, 5_000_000)], postTok: [tb(3, X, M, 5_000_000)] });
  assert.equal(classifyTx(t, W, 'S5')[0].kind, 'send');
});
test('classify: failed tx -> nothing; wallet not in tx -> nothing; Jupiter WSOL leg counts as payment; versioned tx with lookup-table accounts', () => {
  assert.deepEqual(classifyTx(tx({ err: { InstructionError: [0, 'x'] }, post: [10 * L, 0, 0] }), W, 'F'), []);
  assert.deepEqual(classifyTx(tx({ post: [10 * L, 0, 0], postTok: [tb(1, W2, M, 1_000_000)] }), W2, 'N'), []);
  /* WSOL account (key 3, persists) funded with 2 SOL from native; tokens bought with it elsewhere: native -2 SOL, wsol +2 SOL -> net payment is the 2 SOL spent from wsol later; here wsol change = -2 (spent) */
  const j = tx({ keys: [W, 'ata', 'wsolAta'], pre: [3 * L, 0, 2 * L + RENT], post: [3 * L - RENT - 5000, RENT, RENT], preTok: [tb(2, W, WSOL, 2 * L, 9)], postTok: [tb(1, W, M, 7_000_000), tb(2, W, WSOL, 0, 9)] });
  const [e] = classifyTx(j, W, 'J'); assert.equal(e.kind, 'buy'); assert.ok(Math.abs(e.sol - 2) < 1e-6, 'paid 2 SOL through WSOL');
  const v = tx({ keys: [W], loaded: { writable: ['ata'], readonly: [POOL] }, pre: [10 * L, 0, 0], post: [10 * L - 1 * L - RENT - 5000, RENT, 1 * L], postTok: [tb(1, W, M, 1_000_000)] });
  assert.equal(classifyTx(v, W, 'V')[0].kind, 'buy');
});
test('classify: token with unusual decimals (9 and 0)', () => {
  const t9 = tx({ post: [10 * L - 0.5 * L - RENT - 5000, RENT, 0.5 * L], postTok: [tb(1, W, M, 123_456_789_000, 9)] }); assert.ok(Math.abs(classifyTx(t9, W, 'D9')[0].qty - 123.456789) < 1e-9);
  const t0 = tx({ post: [10 * L - 0.5 * L - RENT - 5000, RENT, 0.5 * L], postTok: [tb(1, W, M, 1234, 0)] }); assert.equal(classifyTx(t0, W, 'D0')[0].qty, 1234);
});
test('classify: token-to-token swap and liquidity-style moves are "other", never a buy/sell', () => {
  const sw = tx({ post: [10 * L - 5000, RENT, 0], preTok: [tb(1, W, M2, 3_000_000)], postTok: [tb(1, W, M2, 0), tb(3, W, M, 9_000_000)] });
  assert.ok(classifyTx(sw, W, 'T2T').every(e => e.kind === 'other'));
  const lp = tx({ pre: [10 * L, RENT, 0], post: [10 * L + 3 * L - 5000, RENT, 0], postTok: [tb(1, W, M, 4_000_000)] });   /* tokens in AND SOL in */
  assert.equal(classifyTx(lp, W, 'LP')[0].kind, 'other');
});

/* ---- FIFO engine ---- */
test('spec example: buys 100,150, sell 50, buy 100, sell 300 -> bought 350, sold 350, remaining 0, CLOSED, 5 trades', () => {
  const P = buildPositions([ev('buy', 100, 10, 1), ev('buy', 150, 30, 2), ev('sell', 50, 8, 3), ev('buy', 100, 25, 4), ev('sell', 300, 90, 5)]);
  assert.equal(P.length, 1); const p = P[0]; assert.equal(p.boughtQty, 350); assert.equal(p.soldQty, 350); assert.equal(p.remainingQty, 0); assert.equal(p.status, 'closed'); assert.equal(p.trades, 5);
  /* FIFO by hand: sell50 uses 50 of lot1 (cost 5)-> realized 8-5=3. remaining lots: l1 50 (cost 5), l2 150 (30), l3 100 (25).
     sell300 consumes all 300 -> cost 5+30+25=60, proceeds 90 -> realized 30. total realized 33 */
  assert.ok(Math.abs(p.realized - 33) < 1e-9); assert.equal(p.incomplete, false); assert.ok(Math.abs(p.avgEntry - 65 / 350) < 1e-12);
});
test('1/2 buy once / multiple times and hold: open, average entry, unrealized from mark', () => {
  const P = buildPositions([ev('buy', 100, 10, 1), ev('buy', 100, 30, 2)], { marks: { [M]: 0.3 } })[0];
  assert.equal(P.status, 'open'); assert.equal(P.remainingQty, 200); assert.ok(Math.abs(P.avgEntry - 0.2) < 1e-12); assert.ok(Math.abs(P.unrealized - (200 * 0.3 - 40)) < 1e-9, 'worth 60, cost 40 -> +20'); assert.equal(P.realized, 0);
});
test('3/4 partial then complete sale; FIFO realized across different venues', () => {
  const E = [ev('buy', 100, 10, 1, { venue: 'pump' }), ev('buy', 100, 40, 2, { venue: 'jup' }), ev('sell', 150, 60, 3, { venue: 'raydium' })];
  const P = buildPositions(E)[0]; /* sell150 = 100 from lot1 (cost 10) + 50 of lot2 (cost 20): cost 30, proceeds 60 -> +30 ; remaining 50 qty cost 20 */
  assert.equal(P.status, 'open'); assert.ok(Math.abs(P.realized - 30) < 1e-9); assert.equal(P.remainingQty, 50); assert.ok(Math.abs(P.remainingCost - 20) < 1e-9);
  const Q = buildPositions([...E, ev('sell', 50, 5, 4)])[0]; assert.equal(Q.status, 'closed'); assert.ok(Math.abs(Q.realized - (30 + 5 - 20)) < 1e-9);
});
test('18 position reopened after full close = a NEW position with its own entry and PnL', () => {
  const P = buildPositions([ev('buy', 100, 10, 1), ev('sell', 100, 20, 2), ev('buy', 100, 50, 3)]);
  assert.equal(P.length, 2); const [newer, older] = P; assert.equal(older.status, 'closed'); assert.ok(Math.abs(older.realized - 10) < 1e-9); assert.equal(newer.status, 'open'); assert.equal(newer.cycle, 2); assert.ok(Math.abs(newer.avgEntry - 0.5) < 1e-12); assert.equal(newer.realized, 0);
  assert.deepEqual(counts(P), { all: { open: 1, closed: 1 }, token: { open: 1, closed: 1 } });
});
test('dust: tiny leftover (<=0.1% of peak) is closed and documented; meaningful exposure stays open', () => {
  assert.equal(buildPositions([ev('buy', 1000, 10, 1), ev('sell', 999.5, 20, 2)])[0].status, 'closed');
  assert.equal(buildPositions([ev('buy', 1000, 10, 1), ev('sell', 990, 20, 2)])[0].status, 'open');
});
test('10/8 airdrop / transfer in: unknown cost is labelled, never invented; selling it gives no fabricated profit', () => {
  const P = buildPositions([ev('receive', 100, 0, 1), ev('sell', 40, 12, 2)])[0];
  assert.equal(P.incomplete, true); assert.equal(P.realized, 0, 'no realized profit claimed'); assert.equal(P.unknownQty, 40); assert.equal(P.avgEntry, null);
});
test('9 transfer out is not a sale (no realized PnL); cost basis leaves with the tokens', () => {
  const P = buildPositions([ev('buy', 100, 10, 1), ev('send', 100, 0, 2, { cp: X })])[0];
  assert.equal(P.realized, 0); assert.equal(P.soldQty, 0); assert.equal(P.sentQty, 100); assert.equal(P.status, 'closed');
});
test('11 two wallets of ONE account: moving tokens between them keeps cost+date and creates no profit or loss', () => {
  const E = [ev('buy', 100, 10, 1), ev('send', 100, 0, 2, { cp: W2, id: 'out' }), ev('receive', 100, 0, 2, { wallet: W2, cp: W, id: 'in' }), ev('sell', 100, 30, 3, { wallet: W2 })];
  const P = buildPositions(E, { own: [W, W2] }); const a = P.find(p => p.wallet === W), b = P.find(p => p.wallet === W2);
  assert.equal(a.realized, 0); assert.ok(Math.abs(b.realized - 20) < 1e-9, 'bought for 10 in wallet A, sold for 30 in wallet B -> +20'); assert.equal(b.incomplete, false);
  /* if the receiver is NOT known to be the same user, the tokens arrive with unknown cost */
  const Q = buildPositions(E.slice(0, 3).concat(ev('sell', 100, 30, 3, { wallet: W2 })), { own: [] }).find(p => p.wallet === W2); assert.equal(Q.realized, 0); assert.equal(Q.incomplete, true);
});
test('12 different users holding the same token never mix', () => {
  const P = buildPositions([ev('buy', 100, 10, 1, { wallet: W }), ev('buy', 500, 99, 1, { wallet: X, id: 'x1' }), ev('sell', 100, 15, 2, { wallet: W })]);
  assert.equal(P.length, 2); assert.equal(P.find(p => p.wallet === W).status, 'closed'); assert.equal(P.find(p => p.wallet === X).remainingQty, 500);
});
test('13 missing history: selling more than recorded is flagged, the uncovered part is not profit', () => {
  const P = buildPositions([ev('buy', 100, 10, 5), ev('sell', 300, 90, 6)])[0];
  assert.equal(P.incomplete, true); assert.equal(P.unknownQty, 200); assert.ok(Math.abs(P.realized - (90 * 100 / 300 - 10)) < 1e-9, 'only the covered third of proceeds (30) vs its cost (10) = +20');
  const O = buildPositions([ev('sell', 50, 5, 1)])[0]; assert.equal(O.incomplete, true); assert.equal(O.realized, 0);
});
test('14 duplicate ingestion is idempotent', () => {
  const e = ev('buy', 100, 10, 1, { id: 'same' }); const P = buildPositions([e, e, { ...e }]); assert.equal(P[0].boughtQty, 100); assert.equal(P[0].trades, 1);
});
test('15 failed transaction contributes nothing end to end', () => {
  const bad = tx({ err: 'x', post: [10 * L - 1 * L - RENT, RENT, 1 * L], postTok: [tb(1, W, M, 5_000_000)] });
  assert.equal(buildPositions(classifyTx(bad, W, 'F')).length, 0);
});
test('22 unavailable pricing: no mark -> value/unrealized are null (not 0, not invented); realized still correct', () => {
  const P = buildPositions([ev('buy', 100, 10, 1), ev('sell', 50, 8, 2)])[0]; assert.equal(P.value, null); assert.equal(P.unrealized, null); assert.equal(P.totalPnl, null); assert.ok(Math.abs(P.realized - 3) < 1e-9);
});

/* ---- perps ---- */
test('19 perps: open, increase, partial close with fee, funding, full close; closedPnl and fees are Hyperliquid\'s own', () => {
  const f = (tid, side, px, sz, time, startPosition, closedPnl = 0, fee = 1, dir = '') => ({ tid, coin: 'BTC', side, px, sz, time, startPosition, closedPnl, fee, dir });
  const F = [f(1, 'B', 60000, 1, 1000, 0), f(2, 'B', 62000, 1, 2000, 1), f(3, 'A', 63000, 0.5, 3000, 2, 1000), f(4, 'A', 64000, 1.5, 4000, 1.5, 4500)];   /* avg entry 61000 */
  const P = buildPerps(F, [{ coin: 'BTC', usdc: -12.5, time: 2500 }, { coin: 'BTC', usdc: 3, time: 3500 }, { coin: 'BTC', usdc: 99, time: 9999 }])[0];
  assert.equal(P.status, 'closed'); assert.equal(P.direction, 'long'); assert.equal(P.trades, 4); assert.equal(P.avgEntry, 61000); assert.equal(P.realized, 5500); assert.equal(P.fees, 4); assert.equal(P.funding, -9.5);
  assert.equal(P.realizedNet, 5500 - 4 - 9.5); assert.ok(Math.abs(P.avgExit - (0.5 * 63000 + 1.5 * 64000) / 2) < 1e-9);
});
test('19b perps: duplicates ignored, liquidation flagged, new cycle after close, open short unrealized from mark', () => {
  const f = (tid, side, px, sz, time, sp, cp = 0, dir = '') => ({ tid, coin: 'ETH', side, px, sz, time, startPosition: sp, closedPnl: cp, fee: 0, dir });
  const P = buildPerps([f(1, 'A', 3000, 2, 1, 0), f(1, 'A', 3000, 2, 1, 0), f(2, 'B', 3300, 2, 2, -2, -600, 'Liquidated Short'), f(3, 'A', 3200, 1, 3, 0)], [], { marks: { ETH: 3100 } });
  assert.equal(P.length, 2); const [open, closed] = P; assert.equal(closed.liquidated, true); assert.equal(closed.realized, -600); assert.equal(closed.trades, 2);
  assert.equal(open.direction, 'short'); assert.equal(open.status, 'open'); assert.ok(Math.abs(open.unrealized - (-1 * (3100 - 3200))) < 1e-9, 'short 1 @3200, mark 3100 -> +100');
});

/* ---- predictions ---- */
test('20 predictions: buy, partial sell, settlement/redemption; realized from real fills + payout; open exposure otherwise', () => {
  const a = (id, type, side, size, price, t) => ({ id, type, side, asset: 'TOK1', size, price, usdcSize: size * price, timestamp: t });
  const A = [a('1', 'TRADE', 'BUY', 100, 0.4, 1), a('2', 'TRADE', 'BUY', 100, 0.6, 2), a('3', 'TRADE', 'SELL', 50, 0.9, 3), { id: '4', type: 'REDEEM', asset: 'TOK1', size: 150, price: 1, usdcSize: 150, timestamp: 4 }];
  /* sell50: lot1 cost 40*0.5=20 -> proceeds 45 -> +25. redeem 150: remaining cost 20+60=80, payout 150 -> +70. total +95 */
  const mid = buildPredictions(A.slice(0, 3), { marks: { TOK1: 0.8 } })[0]; assert.equal(mid.status, 'open'); assert.equal(mid.remainingQty, 150); assert.ok(Math.abs(mid.realized - 25) < 1e-9); assert.ok(Math.abs(mid.unrealized - (150 * 0.8 - 80)) < 1e-9);
  const P = buildPredictions(A)[0]; assert.equal(P.status, 'closed'); assert.equal(P.settled, true); assert.ok(Math.abs(P.realized - 95) < 1e-9); assert.equal(P.trades, 3);
  assert.equal(buildPredictions([...A, ...A])[0].realized, P.realized, 'duplicates ignored');
});
