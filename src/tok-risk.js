/* Sniper / bundler / insider wallets for one Solana token, read from Solana Tracker (key stays server-side). Cached briefly; nothing guessed:
 * if the API has no list for a group the group comes back empty with ok:true, and if the API fails the answer is ok:false. */
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export function createTokRisk({ api, now = Date.now, ttlMs = 60000, log = () => {} } = {}) {
  const cache = new Map(), inflight = new Map();
  const num = x => { const n = Number(x); return Number.isFinite(n) ? n : 0; };
  const base = () => (api && api.base) || 'https://data.solanatracker.io';
  const get = async p => { const r = await api.fetchImpl(base() + p, { headers: { 'x-api-key': api.key, accept: 'application/json' } }); if (!r || !r.ok) { const e = new Error('api ' + (r && r.status)); e.status = r && r.status; throw e; } return r.json(); };
  const list = g => ((g && g.wallets) || []).map(x => ({ w: String((x && (x.wallet || x.address)) || ''), pct: num(x && x.percentage), bal: num(x && x.balance) })).filter(x => B58.test(x.w));
  async function load(mint) {
    const j = await get('/tokens/' + mint), risk = (j && j.risk) || {};
    let bundlers = list(risk.bundlers);
    if (!bundlers.length && num(risk.bundlers && risk.bundlers.count) > 0) { try { const b = await get('/tokens/' + mint + '/bundlers'); bundlers = list({ wallets: b && (b.wallets || b.bundlers || b.traders) }); } catch (e) { log('tok risk bundlers failed', e.message); } }
    return { ok: true, snipers: list(risk.snipers), insiders: list(risk.insiders), bundlers, counts: { snipers: num(risk.snipers && risk.snipers.count), insiders: num(risk.insiders && risk.insiders.count), bundlers: num(risk.bundlers && risk.bundlers.count) } };
  }
  async function request(mint) {
    if (!B58.test(String(mint || ''))) return { error: 'bad_mint' };
    if (!api || !api.key) return { unavailable: true };
    const c = cache.get(mint); if (c && now() - c.t < ttlMs) return c.v;
    if (!inflight.has(mint)) inflight.set(mint, load(mint).then(v => { cache.set(mint, { t: now(), v }); if (cache.size > 200) cache.delete(cache.keys().next().value); return v; }, () => ({ ok: false })).finally(() => inflight.delete(mint)));
    return inflight.get(mint);
  }
  return { request };
}
