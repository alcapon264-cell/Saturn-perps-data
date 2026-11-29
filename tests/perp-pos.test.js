import test from 'node:test'; import assert from 'node:assert/strict';
import { classifyFills, unrealized, ACTS } from '../src/perp-pos.js';
let T = 0; const f = (side, sz, start, o = {}) => ({ side, sz: String(sz), px: '100', startPosition: String(start), dir: o.dir || '', closedPnl: String(o.pnl || 0), fee: String(o.fee || 0), tid: ++T, time: 1e12 + T, coin: 'BTC', hash: '0x' + 'a'.repeat(64), ...o.x });
const act = (...fs) => { const c = classifyFills(fs); return c && c.act; };

test('perps: every position event gets its own action (the execution side alone never names it)', () => {
  assert.equal(act(f('B', 2, 0, { dir: 'Open Long' })), 'Open Long');                      // 6 open long
  assert.equal(act(f('B', 1, 2, { dir: 'Open Long' })), 'Add Long');                       // 7 add to long
  assert.equal(act(f('A', 1, 3, { dir: 'Close Long', pnl: 5 })), 'Reduce Long');           // 8 reduce long
  assert.equal(act(f('A', 2, 2, { dir: 'Close Long', pnl: 5 })), 'Close Long');            // 9 close long (a SELL is not a short)
  assert.equal(act(f('A', 2, 0, { dir: 'Open Short' })), 'Open Short');                    // 10
  assert.equal(act(f('A', 1, -2, { dir: 'Open Short' })), 'Add Short');                    // 11
  assert.equal(act(f('B', 1, -3, { dir: 'Close Short', pnl: 5 })), 'Reduce Short');        // 12
  assert.equal(act(f('B', 2, -2, { dir: 'Close Short', pnl: 5 })), 'Close Short');         // 13 close short (a BUY is not a long)
  assert.equal(act(f('A', 3, 1, { dir: 'Long > Short', pnl: 2 })), 'Long > Short');        // 14 reversal
  assert.equal(act(f('B', 3, -1, { dir: 'Short > Long', pnl: 2 })), 'Short > Long');       // 15 reversal
  assert.ok(ACTS.includes('Long > Short'));
});

test('several fills of one order are one event; the remaining position after a partial close is exact', () => {
  const c = classifyFills([f('A', 1, 5, { dir: 'Close Long', pnl: 10, fee: .1 }), f('A', 1.5, 4, { dir: 'Close Long', pnl: 15, fee: .15 }), f('A', .5, 2.5, { dir: 'Close Long', pnl: 5, fee: .05 })]);
  assert.equal(c.act, 'Reduce Long'); assert.equal(c.start, 5); assert.equal(c.end, 2); assert.equal(c.sz, 3); assert.equal(c.closedPnl, 30);   // 16 partial close: 5 -> 2 left
  assert.ok(Math.abs(c.fee - .3) < 1e-9);
  assert.equal(classifyFills([f('A', 2, 2, { dir: 'Close Long' }), f('A', 0, 0)]), null, 'a zero-size fill is malformed');
});

test('what does not add up is not classified (no guessing from Buy/Sell)', () => {
  assert.equal(act(f('B', 1, 0, { dir: '' , x: { startPosition: undefined } })), null, 'no startPosition');
  assert.equal(act(f('A', 2, 0, { dir: 'Open Long' })), null, 'a sell from flat cannot be "Open Long"');
  assert.equal(act(f('A', 2, 2, { dir: 'Open Short' })), null, 'closing a long is not an open short');
  assert.equal(classifyFills([f('B', 1, 0), f('B', 1, 5)]), null, 'fills that do not chain');
  assert.equal(classifyFills([]), null);
});

test('open position P&L: long and short, winning and losing, from the signed position (17-20)', () => {
  assert.equal(unrealized({ szi: 2, entryPx: 100, mark: 110 }).usd, 20);       // 17 winning long
  assert.equal(unrealized({ szi: -2, entryPx: 100, mark: 90 }).usd, 20);       // 18 winning short
  assert.equal(unrealized({ szi: 2, entryPx: 100, mark: 90 }).usd, -20);       // 19 losing long
  assert.equal(unrealized({ szi: -2, entryPx: 100, mark: 110 }).usd, -20);     // 20 losing short
  const u = unrealized({ szi: 3, entryPx: 200, mark: 210, funding: 4 }); assert.equal(u.gross, 30); assert.equal(u.usd, 26); assert.ok(Math.abs(u.pct - 26 / 600 * 100) < 1e-9);   // 23 funding
  assert.equal(unrealized({ szi: 0, entryPx: 100, mark: 110 }), null); assert.equal(unrealized({ szi: 1, entryPx: 0, mark: 110 }), null); assert.equal(unrealized({ szi: 1, entryPx: 100, mark: null }), null);   // 24 nothing invented
});

test('realized P&L: partial and full close, fees subtracted, entry recovered, no cost basis -> no number (21-24)', () => {
  const part = classifyFills([f('A', 1, 3, { dir: 'Close Long', pnl: 10, fee: 0.5 })]);        // 21 partial close
  assert.equal(part.closedPnl, 10); assert.equal(part.net, 9.5); assert.equal(part.entryPx, 90);
  const full = classifyFills([f('A', 2, 2, { dir: 'Close Long', pnl: 40, fee: 1 })]);           // 22 full close
  assert.equal(full.net, 39); assert.equal(full.entryPx, 80);
  const sh = classifyFills([f('B', 2, -2, { dir: 'Close Short', pnl: 30, fee: 1 })]); assert.equal(sh.entryPx, 115); assert.equal(sh.net, 29);
  const none = classifyFills([f('A', 2, 2, { dir: 'Close Long', x: { closedPnl: undefined } })]); assert.equal(none.net, null); assert.equal(none.entryPx, null);   // 24 missing -> null
  assert.equal(classifyFills([f('B', 1, 0, { dir: 'Open Long', fee: 1 })]).net, null, 'an open has no realized P&L');
});
