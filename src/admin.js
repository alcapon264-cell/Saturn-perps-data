/* r855 admin: a read-only overview for the Saturn owner, plus a tiny public event counter.
 * - GET /v1/admin/overview needs the owner's code in "Authorization: Bearer <code>" (env ADMIN_TOKEN, or ADMIN_STATUS_TOKEN). Compared in constant time, attempts per IP are limited.
 *   If neither env var is set (24+ characters) the route does not exist (404).
 * - POST /v1/ev counts anonymous app events (launch ok/failed, swap ok/failed, sign-in, wallet connect). Fixed list of kinds and reasons, no addresses, no user data,
 *   counted in memory per UTC day for 14 days. A restart empties the counters.
 * Nothing here can change a fee, a wallet or any setting. */
import { createHash, timingSafeEqual } from 'node:crypto';
export const EV_KINDS = ['launch_ok', 'launch_fail', 'first_buy', 'swap_ok', 'swap_fail', 'signin', 'wallet_ok', 'wallet_fail'];
export const EV_REASONS = ['no_sol', 'upload', 'busy', 'rejected', 'route', 'slippage', 'timeout', 'other'];
export const EV_NETS = ['sol', 'eth', 'base', 'arb', 'poly', 'bnb', 'rh', 'other'];
const DAYS = 14;
export function createAdmin({ token = '', now = Date.now, limiter = () => false, getStatus = async () => ({}), tokMetaStats = () => null, fees = async () => null } = {}) {
  const tok = String(token || '').trim(), enabled = tok.length >= 24;
  const dig = x => createHash('sha256').update(String(x)).digest();
  const days = new Map();   /* 'YYYY-MM-DD' -> { c: {kind: n}, r: {'kind|reason': n}, n: {net: n} } */
  const dayKey = t => new Date(t).toISOString().slice(0, 10);
  function record(b) {
    if (!b || typeof b !== 'object') return false;
    const kind = String(b.kind || ''); if (!EV_KINDS.includes(kind)) return false;
    const reason = b.reason == null ? '' : String(b.reason), net = b.net == null ? '' : String(b.net);
    if (reason && !EV_REASONS.includes(reason)) return false; if (net && !EV_NETS.includes(net)) return false;
    const k = dayKey(now()); let d = days.get(k); if (!d) { d = { c: {}, r: {}, n: {} }; days.set(k, d); while (days.size > DAYS) days.delete(days.keys().next().value); }
    d.c[kind] = (d.c[kind] || 0) + 1; if (reason) d.r[kind + '|' + reason] = (d.r[kind + '|' + reason] || 0) + 1; if (net) d.n[net] = (d.n[net] || 0) + 1;
    return true;
  }
  function sum(from, to) { const out = { c: {}, r: {}, n: {} }; for (const [k, d] of days) { if (k < from || k > to) continue; for (const x of ['c', 'r', 'n']) for (const [a, v] of Object.entries(d[x])) out[x][a] = (out[x][a] || 0) + v; } return out; }
  function authorize(header, ip) {
    if (!enabled) return 404;
    if (limiter(ip + '|admin-auth', 10)) return 429;
    const m = /^Bearer (\S{1,512})$/.exec(String(header || '')); if (!m) return 401;
    return timingSafeEqual(dig(m[1]), dig(tok)) ? 200 : 401;
  }
  async function overview() {
    const t = now(), today = dayKey(t), yest = dayKey(t - 864e5), wk = dayKey(t - 6 * 864e5);
    const st = await getStatus().catch(() => ({})); let fe = null; try { fe = await fees(); } catch { fe = null; }
    const A = st && st.admin || {};
    const daily = []; for (let i = 13; i >= 0; i--) { const k = dayKey(t - i * 864e5), d = days.get(k); daily.push({ day: k, ...(d ? d.c : {}) }); }
    return {
      ok: true, at: Math.floor(t / 1000),
      health: { ok: !!st.ok, uptimeSec: st.uptimeSec ?? null, dbOk: st.db ? !!st.db.ok : null, memory: A.memory || null, commit: st.commit || null, leader: st.leader ?? null },
      revenue: { perps: fe || null, swaps: null, launches: null, note: 'Perps fees are read from Hyperliquid. Swap and launch fees go straight to the treasury on-chain; the server does not track them yet.' },
      providers: tokMetaStats() || null,
      events: { today: sum(today, today), yesterday: sum(yest, yest), week: sum(wk, today), daily, since: 'last restart (memory only)' },
      notConnected: ['reports', 'treasury_balance', 'provider_quotas']
    };
  }
  return Object.freeze({ enabled, record, authorize, overview, _days: days });
}
