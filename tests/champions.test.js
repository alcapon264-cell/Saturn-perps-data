import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createChampions, streakOf, rankTraders, checkinMessage, dayOf } from '../src/champions.js';
import { b58encode } from '../src/solana.js';

const NOW = Date.parse('2026-12-07T10:00:00Z');
function keypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return { wallet: b58encode(new Uint8Array(raw)), raw: m => crypto.sign(null, Buffer.from(m), privateKey), sign: m => b58encode(new Uint8Array(crypto.sign(null, Buffer.from(m), privateKey))) };
}
function memDb() {
  const rows = [];
  return { rows, async query(sql, p = []) {
    if (/INSERT INTO champ_checkins/.test(sql)) { if (!rows.some(r => r.wallet === p[0] && r.day === p[1])) rows.push({ wallet: p[0], day: p[1], ts: p[2] }); return { rows: [] }; }
    if (/FROM champ_checkins/.test(sql)) return { rows: rows.filter(r => r.day >= p[0]).map(r => ({ wallet: r.wallet, day: r.day })) };
    if (/DISTINCT wallet FROM ledger_events/.test(sql)) return { rows: [] };
    throw new Error('unexpected sql ' + sql);
  } };
}
const mk = (db, solUsd = () => 150) => createChampions({ db, ledgerStore: { async events() { return []; } }, solUsd, now: () => NOW });

test('streakOf counts consecutive UTC days and dies after a gap', () => {
  const d = (n) => dayOf(NOW - n * 86400000), t = dayOf(NOW);
  assert.equal(streakOf(new Set([d(0), d(1), d(2)]), t), 3);
  assert.equal(streakOf(new Set([d(1), d(2)]), t), 2);          /* not yet checked in today: still alive */
  assert.equal(streakOf(new Set([d(2), d(3)]), t), 0);          /* missed yesterday: broken */
  assert.equal(streakOf(new Set([d(0), d(2)]), t), 1);
});

test('rankTraders: only closed positions with a recorded cost, inside the window, in USD', () => {
  const pos = (id, realized, closedAt, over = {}) => ({ id, status: 'closed', closedAt, realized, realizedCostBasis: 1, ...over });
  const m = new Map([
    ['A', [pos('1', 2, 1000), pos('2', -0.5, 1000)]],
    ['B', [pos('3', 3, 1000), pos('4', 9, 10, {}), pos('5', 5, 1000, { realizedCostBasis: 0 }), pos('6', 7, 1000, { status: 'open' })]],
  ]);
  const r = rankTraders(m, 500, 100);
  assert.deepEqual(r.map(x => [x.wallet, x.rank, x.value, x.winRate]), [['B', 1, 300, 100], ['A', 2, 150, 50]]);
});

test('check-in: valid signature stores one row per day; wrong signer, wrong day and bad input are refused', async () => {
  const db = memDb(), c = mk(db), k = keypair(), today = dayOf(NOW);
  assert.equal((await c.checkin({ wallet: k.wallet, day: today, sig: k.sign(checkinMessage(k.wallet, today)) }))[0], 200);
  assert.equal((await c.checkin({ wallet: k.wallet, day: today, sig: k.sign(checkinMessage(k.wallet, today)) }))[0], 200);
  assert.equal(db.rows.length, 1);
  const o = keypair();
  assert.equal((await c.checkin({ wallet: k.wallet, day: dayOf(NOW - 86400000), sig: o.sign(checkinMessage(k.wallet, dayOf(NOW - 86400000))) }))[0], 401);
  assert.equal((await c.checkin({ wallet: k.wallet, day: dayOf(NOW - 3 * 86400000), sig: k.sign('x') }))[0], 400);
  assert.equal((await c.checkin({ wallet: 'nope', day: today, sig: 'x' }))[0], 400);
  assert.equal(db.rows.length, 1);
});

test('streaks leaderboard ranks wallets and returns my rank', async () => {
  const db = memDb(), c = mk(db), a = keypair(), b = keypair();
  const put = async (k, n) => { for (let i = 0; i < n; i++) { const day = dayOf(NOW - i * 86400000); db.rows.push({ wallet: k.wallet, day, ts: NOW }); } };
  await put(a, 5); await put(b, 2);
  const [code, body] = await c.api(new URLSearchParams({ kind: 'streaks', w: b.wallet }));
  assert.equal(code, 200); assert.deepEqual(body.rows.map(r => [r.wallet, r.value, r.rank]), [[a.wallet, 5, 1], [b.wallet, 2, 2]]);
  assert.deepEqual(body.me, { rank: 2, value: 2 });
});

test('api: creators not available yet; bad kind/period rejected; traders without a SOL price is a 503', async () => {
  const c = mk(memDb(), () => null);
  assert.equal((await c.api(new URLSearchParams({ kind: 'creators' })))[0], 501);
  assert.equal((await c.api(new URLSearchParams({ kind: 'x' })))[0], 400);
  assert.equal((await c.api(new URLSearchParams({ kind: 'traders', period: '9y' })))[0], 400);
  assert.equal((await c.api(new URLSearchParams({ kind: 'traders', period: '30d' })))[0], 503);
});

test('check-in accepts a base64 signature when enc is b64', async () => {
  const db = memDb(), c = mk(db), k = keypair(), today = dayOf(NOW);
  const sig = k.raw(checkinMessage(k.wallet, today)).toString('base64');
  assert.equal((await c.checkin({ wallet: k.wallet, day: today, sig, enc: 'b64' }))[0], 200);
  assert.equal(db.rows.length, 1);
  assert.equal((await c.checkin({ wallet: k.wallet, day: today, sig: sig.slice(2) + 'AA', enc: 'b64' }))[0], 401);
});

test('champions: market leaderboard rows (profitable only, identity fields), projected rank for a Saturn user', async () => {
  const { createChampions } = await import('../src/champions.js');
  const A = '4rXYhaQnKaVxLq3Z7JmWc8Rk9pVd5sTgUy2Nb1FeQnpB', B = '8Mt6hbQnKaVxLq3Z7JmWc8Rk9pVd5sTgUy2Nb1FeXB4s', C = 'Gef3hbQnKaVxLq3Z7JmWc8Rk9pVd5sTgUy2Nb1Fe2jNm';
  let url = '', hdr = null;
  const fetchImpl = async (u, o) => { if (u.includes('leaderboard')) { url = u; hdr = o.headers; } return { ok: true, status: 200, json: async () => ({ traders: [
    { wallet: A, period: { realized: 5000 }, winRate: 0.7, counts: { trades: 40 }, identity: { name: 'Alpha', twitter: '@alpha', avatar: 'https://x.test/a.png' } },
    { wallet: B, period: { realized: -20 } }, { wallet: C, period: { realized: 900 }, winRate: 55 }] }) }; };
  const db = { query: async () => ({ rows: [] }) }, ledgerStore = { events: async () => [] };
  const ch = createChampions({ db, ledgerStore, solUsd: () => 100, api: { key: 'secret', fetchImpl }, marketTraders: true });
  const [code, body] = await ch.api(new URLSearchParams('kind=traders&period=7d&limit=50'));
  assert.equal(code, 200); assert.equal(body.rows.length, 2);
  assert.equal(body.rows[0].wallet, A); assert.equal(body.rows[0].name, 'Alpha'); assert.equal(body.rows[0].handle, 'alpha'); assert.equal(body.rows[0].winRate, 70); assert.equal(body.rows[1].winRate, 55);
  assert.ok(url.includes('days=7') && !url.includes('secret')); assert.equal(hdr['x-api-key'], 'secret');
});

test('champions: top traders get up to three token icons from their positions (filled in the background)', async () => {
  const { createChampions } = await import('../src/champions.js');
  const A = '4rXYhaQnKaVxLq3Z7JmWc8Rk9pVd5sTgUy2Nb1FeQnpB', M = 'So11111111111111111111111111111111111111112';
  const fetchImpl = async (u) => ({ ok: true, status: 200, json: async () => u.includes('/positions') ? { positions: [{ token: M, meta: { symbol: 'WSOL', image: 'https://x.test/s.png' } }, { token: 'bad', meta: {} }] } : { traders: [{ wallet: A, period: { realized: 10 } }] } });
  const ch = createChampions({ db: { query: async () => ({ rows: [] }) }, ledgerStore: { events: async () => [] }, solUsd: () => 100, api: { key: 'k', fetchImpl }, marketTraders: true });
  const q = () => new URLSearchParams('kind=traders&period=30d&limit=10&wait=0');
  const [, b1] = await ch.api(q()); assert.equal(b1.rows[0].tokens, undefined);
  await new Promise(r => setTimeout(r, 30));
  const [, b2] = await ch.api(q()); assert.deepEqual(b2.rows[0].tokens, [{ mint: M, symbol: 'WSOL', image: 'https://x.test/s.png' }]);
});

test('perps tab ranks the Hyperliquid leaderboard by window profit', async () => {
  const A = '0x' + 'a'.repeat(40), B = '0x' + 'b'.repeat(40);
  const body = { leaderboardRows: [
    { ethAddress: B, displayName: 'whale', windowPerformances: [['day', { pnl: '10.5' }], ['week', { pnl: '300' }], ['month', { pnl: '900' }], ['allTime', { pnl: '5000' }]] },
    { ethAddress: A, windowPerformances: [['day', { pnl: '99' }], ['week', { pnl: '100' }], ['month', { pnl: '2000' }], ['allTime', { pnl: '3000' }]] },
    { ethAddress: '0x' + 'c'.repeat(40), windowPerformances: [['day', { pnl: '-5' }]] } ] };
  const ch = createChampions({ db: { query: async () => ({ rows: [{ user_addr: A }, { user_addr: B }] }) }, ledgerStore: {}, solUsd: () => 1, api: { fetchImpl: async () => ({ ok: true, status: 200, json: async () => body }) } });
  const [s, b] = await ch.api(new URLSearchParams({ kind: 'perps', period: '30d' }));
  assert.equal(s, 200); assert.deepEqual(b.rows.map(x => [x.wallet, x.value, x.rank]), [[A, 2000, 1], [B, 900, 2]]); assert.equal(b.rows[1].name, 'whale');
  const [, d] = await ch.api(new URLSearchParams({ kind: 'perps', period: '24h' }));
  assert.deepEqual(d.rows.map(x => x.wallet), [A, B]);
});
