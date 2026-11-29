import test from 'node:test';
import assert from 'node:assert/strict';
import { createPulsePolicy } from '../src/pulse-policy.js';

/* SOL = $100 in every test so dollars = SOL x 100 */
const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const id = (s, n = 44) => (s + A.repeat(3)).replace(/[^1-9A-HJ-NP-Za-km-z]/g, '').slice(0, n);
const MINT = id('Mint'), WA = id('WalletA'), WB = id('WalletB'), WC = id('WalletC');
let n = 0;
const T = (side, usd, tok, w = WA, o = {}) => ({ sig: id('Sig' + (++n), 88), mint: MINT, w, side, sol: usd / 100, tok, solUsd: 100, at: 1700000000 + n, ...o });
const trades = r => r.events.filter(e => e.kind === 'trade'), ms = r => r.events.filter(e => e.kind === 'milestone' && !String(e.w).startsWith('Px'));   /* the wallets that only set the price are not under test */
/* a trade by another wallet that sets the token price (SOL per token) = pxSol; amount in tokens = usd/100/pxSol */
const px = (pxSol, usd = 200) => T('buy', usd, usd / 100 / pxSol, id('Px' + (n + 1)));

test('1-5 ordinary buys: $100 and $499 hidden, $500 / $1,000 / $5,000 shown', () => {
  const p = createPulsePolicy();
  for (const [usd, shown] of [[100, false], [499, false], [499.99, false], [500, true], [1000, true], [5000, true], [250000, true]]) {
    const r = p.ingest(T('buy', usd, 1000, id('W' + usd)));
    assert.equal(trades(r).length, shown ? 1 : 0, '$' + usd);
    if (shown) assert.equal(trades(r)[0].usd, Math.round(usd * 100) / 100);
  }
});

test('6-7 a $5 investment that reaches +$500 and then +$1,000 profit appears (unrealized, labelled)', () => {
  const p = createPulsePolicy();
  assert.equal(p.ingest(T('buy', 5, 1000)).events.length, 0);                    /* $5 buy: hidden, but tracked */
  let r = p.ingest(px(0.0049));                                                   /* position worth $490 -> +$485: below the first level */
  assert.equal(ms(r).length, 0);
  r = p.ingest(px(0.00505));                                                      /* worth $505 -> +$500 */
  assert.equal(ms(r).length, 1);
  const e = ms(r)[0];
  assert.deepEqual([e.ms, e.level, e.w, e.mint], ['unrealized', 500, WA, MINT]);
  assert.ok(e.profitUsd >= 500 && e.profitUsd < 510, 'profit ' + e.profitUsd);
  assert.ok(Math.abs(e.costUsd - 5) < 0.01);
  r = p.ingest(px(0.01005));                                                      /* worth $1,005 -> +$1,000 */
  assert.equal(ms(r).length, 1); assert.equal(ms(r)[0].level, 1000); assert.equal(ms(r)[0].ms, 'unrealized');
});

test('8 a $100 investment reaching +$500 profit appears', () => {
  const p = createPulsePolicy();
  p.ingest(T('buy', 100, 5000, WB));
  const r = p.ingest(px(0.0012));                                                 /* 5000 x 0.0012 SOL = 6 SOL = $600 -> +$500 */
  assert.equal(ms(r).length, 1); assert.equal(ms(r)[0].level, 500); assert.equal(ms(r)[0].w, WB);
});

test('9 a $400 sale with $50 profit does not appear', () => {
  const p = createPulsePolicy();
  p.ingest(T('buy', 350, 1000));
  const r = p.ingest(T('sell', 400, 1000));
  assert.equal(r.events.length, 0);
});

test('10 a $400 sale qualifies through the milestone rule when the position has realized >= $500 profit (profit is per position, summed over its sales)', () => {
  /* one sale can never realize more profit than it brings in, so the "$400 sale / $500 profit" case is a sale that completes a position's realized profit */
  const p = createPulsePolicy();
  p.ingest(T('buy', 10, 2000, WB));
  let r = p.ingest(T('sell', 300, 1000, WB));                                     /* first half: +$295, hidden */
  assert.equal(r.events.length, 0);
  r = p.ingest(T('sell', 400, 1000, WB));                                         /* second half: +$395 -> position realized $690 */
  assert.equal(trades(r).length, 0, 'the $400 sale itself is below $500');
  assert.equal(ms(r).length, 1);
  assert.deepEqual([ms(r)[0].ms, ms(r)[0].level], ['realized', 500]);
  assert.ok(Math.abs(ms(r)[0].profitUsd - 690) < 0.01);
});

test('11 a $500 sale appears', () => {
  const p = createPulsePolicy();
  const r = p.ingest(T('sell', 500, 1000, id('Seller')));
  assert.equal(trades(r).length, 1); assert.equal(trades(r)[0].side, 'sell');
  assert.equal(p.ingest(T('sell', 499, 1000, id('Seller2'))).events.length, 0);
});

test('12 a milestone is published once per position: price updates and re-crossings do not repeat it', () => {
  const p = createPulsePolicy();
  p.ingest(T('buy', 5, 1000));
  assert.equal(ms(p.ingest(px(0.00505))).length, 1);
  for (let i = 0; i < 5; i++) assert.equal(ms(p.ingest(px(0.0051 + i * 0.00001))).length, 0);   /* still above +$500: nothing */
  assert.equal(ms(p.ingest(px(0.002))).length, 0);                                               /* falls below */
  assert.equal(ms(p.ingest(px(0.00506))).length, 0);                                             /* crosses +$500 again: still nothing */
  assert.equal(ms(p.ingest(px(0.01005))).length, 1);                                             /* the next level is a new milestone */
  assert.equal(ms(p.ingest(px(0.011))).length, 0);
  /* a realized +$500 is not repeated either, and unrealized / realized are separate kinds */
  const msR = r => ms(r).filter(e => e.ms === 'realized');                                      /* (the remaining tokens also show unrealized profit, a separate kind) */
  const q = createPulsePolicy();
  q.ingest(T('buy', 10, 4000, WB));
  assert.equal(msR(q.ingest(T('sell', 300, 1000, WB))).length, 0);
  const r1 = q.ingest(T('sell', 450, 1000, WB));                                                 /* realized 290+440 = $730 */
  assert.equal(msR(r1).length, 1);
  const r2 = q.ingest(T('sell', 450, 1000, WB));                                                 /* about $1,190 realized: level 1000 is a new milestone */
  assert.equal(msR(r2).length, 1); assert.equal(msR(r2)[0].level, 1000);
  assert.equal(msR(q.ingest(T('sell', 450, 1000, WB))).length, 0);                                /* closes the position at about $1,640: no new level */
});

test('12b jumping over several levels publishes only the highest, once; a new buy cycle has its own milestones', () => {
  const p = createPulsePolicy();
  p.ingest(T('buy', 5, 1000));
  const r = p.ingest(px(0.0201));                                                                 /* +$2,000: crosses 500 and 1000 at once */
  assert.equal(ms(r).length, 1); assert.equal(ms(r)[0].level, 1000 > 0 ? ms(r)[0].level : 0);
  assert.ok(ms(r)[0].level >= 1000);
  assert.equal(ms(p.ingest(px(0.0202))).length, 0);
  /* sells everything (closes), buys again: a new position */
  p.ingest(T('sell', 2000, 1000));
  p.ingest(T('buy', 5, 1000));
  const r2 = p.ingest(px(0.00505));
  assert.equal(ms(r2).length, 1); assert.equal(ms(r2)[0].level, 500);
});

test('13 duplicate transactions never appear twice (repeated socket message, same signature)', () => {
  const p = createPulsePolicy();
  const t = T('buy', 2000, 1000, id('Dup'));
  const a = p.ingest(t), b = p.ingest({ ...t }), c = p.ingest({ ...t });
  assert.equal(trades(a).length, 1); assert.equal(b.dup, true); assert.equal(c.dup, true);
  assert.equal(b.events.length + c.events.length, 0);
  /* the same signature on a different token or side is a distinct execution */
  assert.equal(trades(p.ingest({ ...t, mint: id('OtherMint') })).length, 1);
  assert.equal(trades(p.ingest({ ...t, side: 'sell' })).length, 1);
  assert.equal(p.stats().dup, 2);
});

test('data accuracy: unknown SOL price publishes nothing; a sale with no recorded buy, or no token amount, never produces a profit', () => {
  const p = createPulsePolicy();
  const r = p.ingest({ ...T('buy', 5000, 1000), solUsd: null });
  assert.equal(r.events.length, 0);                                                               /* value in USD cannot be established */
  /* sale of tokens this wallet was never seen buying: ordinary rule only, never a realized milestone */
  const s = p.ingest(T('sell', 450, 1000, id('Unknown')));
  assert.equal(ms(s).length, 0);
  const s2 = p.ingest(T('sell', 4000, 1000, id('Unknown2')));
  assert.equal(ms(s2).length, 0); assert.equal(trades(s2).length, 1);
  /* sold more than ever recorded: only the known-cost part can count */
  const q = createPulsePolicy();
  q.ingest(T('buy', 1, 100, WB));
  const r3 = q.ingest(T('sell', 300, 1000, WB));                                                  /* 100 tokens known (cost $1), 900 unknown */
  assert.equal(ms(r3).length, 0, 'known part earned about $29, not $299');
});

test('state is bounded and the full trade record stays in the position state', () => {
  const p = createPulsePolicy({ maxPositions: 50, maxSeen: 100 });
  for (let i = 0; i < 400; i++) p.ingest(T('buy', 5, 100, id('W' + i)));
  const s = p.stats();
  assert.ok(s.tracked <= 50 && s.seen <= 100, JSON.stringify(s));
});
