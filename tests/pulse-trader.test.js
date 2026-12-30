import test from 'node:test'; import assert from 'node:assert/strict';
import { createPulseTrader } from '../src/pulse-trader.js';
const A = '0x' + 'ab'.repeat(20), NOW = 1_700_000_000_000, DAY = 86400000;
const J = o => ({ ok: true, status: 200, json: async () => o });
function hlFetch(calls) { return async (url, init) => { const b = JSON.parse(init.body); calls.push(b);
  if (b.type === 'clearinghouseState' && !b.dex) return J({ marginSummary: { accountValue: '1000.5' }, assetPositions: [{ position: { coin: 'BTC', szi: '-0.5', entryPx: '60000', positionValue: '29000', unrealizedPnl: '1000', leverage: { value: 5 }, cumFunding: { sinceOpen: '20' } } }, { position: { coin: 'ETH', szi: '0', entryPx: '3000' } }] });
  if (b.type === 'clearinghouseState') return J({ marginSummary: { accountValue: '200' }, assetPositions: [{ position: { coin: 'xyz:TSLA', szi: '10', entryPx: '250', positionValue: '2400', unrealizedPnl: '-100', leverage: { value: 3 }, cumFunding: { sinceOpen: '0' } } }] });
  if (b.type === 'userFills') return J([
    { coin: 'BTC', hash: 'h1', time: NOW - DAY, closedPnl: '300', fee: '2', dir: 'Close Short', sz: '1', px: '59000' }, { coin: 'BTC', hash: 'h1', time: NOW - DAY, closedPnl: '100', fee: '1', dir: 'Close Short', sz: '1', px: '59000' },
    { coin: 'ETH', hash: 'h2', time: NOW - 2 * DAY, closedPnl: '-50', fee: '1', dir: 'Close Long', sz: '1', px: '3000' }, { coin: 'BTC', hash: 'h3', time: NOW - 3 * DAY, closedPnl: '0', fee: '1', dir: 'Open Short', sz: '1', px: '60000' },
    { coin: 'BTC', hash: 'old', time: NOW - 40 * DAY, closedPnl: '9999', fee: '0', dir: 'Close Long', sz: '1', px: '1' }]);
  throw new Error('unexpected ' + b.type); }; }

test('Hyperliquid trader: balance, open positions (own entry, size, funding) and 30-day stats from the trader\'s own fills', async () => {
  const calls = [], T = createPulseTrader({ fetchImpl: hlFetch(calls), now: () => NOW });
  const [code, r] = await T.get(A.toUpperCase().replace('0X', '0x'), 'hl'); assert.equal(code, 200); assert.equal(r.venue, 'hyperliquid'); assert.equal(r.addr, A);
  assert.equal(r.balance, 1200.5); assert.equal(r.positions.length, 2, 'a zero-size position is not open');
  const b = r.positions.find(p => p.sym === 'BTC'); assert.equal(b.side, 'Short'); assert.equal(b.size, 0.5); assert.equal(b.entryPx, 60000); assert.equal(b.pnl, 980, 'provider unrealized 1000 minus funding 20'); assert.equal(b.lev, 5);
  const s = r.positions.find(p => p.stock); assert.equal(s.sym, 'TSLA'); assert.equal(s.side, 'Long'); assert.equal(r.openPnl, 880);
  assert.equal(r.stats.trades, 3, 'three orders in the window; the 40-day-old one is outside'); assert.equal(r.stats.closes, 2); assert.equal(r.stats.wins, 1); assert.equal(r.stats.winRate, 50);
  assert.equal(r.stats.realized, 400 - 3 + (-50 - 1) + (0 - 1), 'closed P&L minus all fees in the window'); assert.equal(r.stats.curve.length, 3);
  assert.ok(calls.every(c => c.user === A), 'only this address is asked for');
});
test('cached 8 s, concurrent calls share one lookup, bad input and failures never invent data', async () => {
  const calls = []; let t = NOW; const T = createPulseTrader({ fetchImpl: hlFetch(calls), now: () => t });
  await Promise.all([T.get(A, 'hl'), T.get(A, 'hl')]); const n = calls.length; await T.get(A, 'hl'); assert.equal(calls.length, n, 'cache'); t += 31000; await T.get(A, 'hl'); assert.ok(calls.length > n);
  assert.equal((await T.get('0x123', 'hl'))[0], 400); assert.equal((await T.get(A, 'x'))[0], 400); assert.equal((await T.get('', 'pm'))[0], 400);
  const bad = createPulseTrader({ fetchImpl: async () => ({ ok: false, status: 500 }), now: () => NOW }); const [c, r] = await bad.get(A, 'hl'); assert.equal(c, 502); assert.equal(r.ok, false); assert.ok(!('balance' in r));
});
test('Polymarket trader: value, open positions with their own P&L, closed positions for the stats', async () => {
  const f = async url => /\/value/.test(url) ? J([{ user: A, value: 321.5 }]) : /status=CLOSED/.test(url) ? J([{ title: 'Q1', outcome: 'Yes', avgPrice: .4, realizedPnl: 50, timestamp: 5 }, { title: 'Q2', outcome: 'No', avgPrice: .6, realizedPnl: -20, timestamp: 4 }])
    : J([{ title: 'Fed cut?', outcome: 'Yes', size: 100, avgPrice: .5, curPrice: .6, currentValue: 60, initialValue: 50, cashPnl: 10, percentPnl: 20 }, { title: 'gone', outcome: 'No', size: 0 }]);
  const T = createPulseTrader({ fetchImpl: f, now: () => NOW }); const [code, r] = await T.get(A, 'pm'); assert.equal(code, 200);
  assert.equal(r.balance, 321.5); assert.equal(r.positions.length, 1); assert.equal(r.positions[0].pnl, 10); assert.equal(r.openPnl, 10); assert.equal(r.stats.trades, 2); assert.equal(r.stats.wins, 1); assert.equal(r.stats.realized, 30); assert.equal(r.stats.winRate, 50);
});

test('Hyperliquid trader: a wallet with 0 in perps but dollars in Spot shows the spot dollars, not a false zero', async () => {
  const f = async (url, init) => { const b = JSON.parse(init.body);
    if (b.type === 'clearinghouseState') return J({ marginSummary: { accountValue: '0' }, assetPositions: [] });
    if (b.type === 'userFills') return J([]);
    if (b.type === 'spotClearinghouseState') return J({ balances: [{ coin: 'USDC', total: '1234.5' }, { coin: 'PURR', total: '99' }] });
    throw new Error('unexpected ' + b.type); };
  const T = createPulseTrader({ fetchImpl: f, now: () => NOW });
  const [code, r] = await T.get(A, 'hl'); assert.equal(code, 200); assert.equal(r.balance, 1234.5); assert.equal(r.balanceFrom, 'spot'); assert.equal(r.spotUsd, 1234.5);
});
test('Hyperliquid trader: spot lookup failing never breaks the profile', async () => {
  const f = async (url, init) => { const b = JSON.parse(init.body);
    if (b.type === 'clearinghouseState') return J({ marginSummary: { accountValue: '0' }, assetPositions: [] });
    if (b.type === 'userFills') return J([]);
    throw new Error('down'); };
  const T = createPulseTrader({ fetchImpl: f, now: () => NOW });
  const [code, r] = await T.get(A, 'hl'); assert.equal(code, 200); assert.equal(r.balance, 0); assert.equal(r.balanceFrom, 'perps');
});

test('r708 Polymarket trader: every buy / sell / redeem comes back as trades (v2 snake_case or v1 names), newest first', async () => {
  const fetchImpl = async u => ({ ok: true, json: async () => {
    if (u.includes('/activity')) return { data: [
      { type: 'TRADE', side: 'BUY', usdc_size: 54, size: 100, price: 0.54, title: 'Lions vs. Vikings', outcome: 'Lions', timestamp: 1800000300 },
      { type: 'TRADE', side: 'SELL', usdcSize: 30, size: 50, price: 0.6, title: 'Lions vs. Vikings', outcome: 'Lions', timestamp: 1800000200000 },
      { type: 'REDEEM', usdc_size: 0, size: 50, title: 'Old market', outcome: 'No', timestamp: 1800000100 },
      { type: 'TRADE', side: 'BUY', title: '', timestamp: 1 }] };
    if (u.includes('/value')) return [{ value: 10 }];
    return [];
  } });
  const T = createPulseTrader({ fetchImpl, now: () => 1800000400000 });
  const [code, j] = await T.get('0x' + 'a'.repeat(40), 'pm');
  assert.equal(code, 200); assert.equal(j.trades.length, 3);
  assert.deepEqual(j.trades.map(x => [x.side, x.usd, x.at]), [['buy', 54, 1800000300], ['sell', 30, 1800000200], ['redeem', 0, 1800000100]]);
});

test('Polymarket trader: every closed prediction (up to 50) reaches the profile, newest first', async () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({ title: 'Q' + i, outcome: 'Yes', avgPrice: .5, realizedPnl: i % 2 ? -1 : 2, timestamp: 1000 + (i * 7) % 30 }));
  const f = async url => /\/value/.test(url) ? J([{ user: A, value: 1 }]) : /status=CLOSED/.test(url) ? J(rows) : J([]);
  const T = createPulseTrader({ fetchImpl: f, now: () => NOW }); const [code, r] = await T.get(A, 'pm'); assert.equal(code, 200);
  assert.equal(r.stats.trades, 30); assert.equal(r.stats.recent.length, 30, 'not cut to 12');
  const at = r.stats.recent.map(x => x.at); assert.deepEqual(at, [...at].sort((a, b) => b - a), 'newest first');
});
