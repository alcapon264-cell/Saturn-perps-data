/* r225 Historical backfill for the trading ledger. Server-side (does not need the app open), resumable, idempotent.
 * Per wallet it keeps a checkpoint {newest, before, done, failed:{sig:tries}, status, err, txCount}:
 *   1. head   : signatures newer than `newest` (new activity) are always processed first, then `newest` moves forward;
 *   2. failed : signatures whose transaction could not be fetched are retried (up to 8 tries, then reported, never silently dropped);
 *   3. backfill: pages BACKWARD from `before` until the provider returns no more signatures (`done`). A run stops after maxTxPerRun transactions
 *      with status 'partial' and the cursor saved, so the next run continues exactly there. History is never cut at an arbitrary limit.
 * Events are unique by id, so re-running, overlapping runs and retries cannot create duplicates.
 * Provider calls are injected (rpc.signatures / rpc.tx): nothing here holds a key or a URL. */
import { classifyTx } from './ledger.js';
const RETRY_EPOCH = 1;
const SIG = /^[1-9A-HJ-NP-Za-km-z]{60,100}$/, ADDR = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export const emptyState = () => ({ newest: null, before: null, done: false, failed: {}, status: 'new', err: null, txCount: 0, eventCount: 0, updatedAt: 0 });

export function createMemoryStore() {
  const st = new Map(), ev = new Map();
  return { async getState(w) { return st.has(w) ? JSON.parse(JSON.stringify(st.get(w))) : null; }, async saveState(w, s) { st.set(w, JSON.parse(JSON.stringify(s))); },
    async putEvents(list) { let n = 0; for (const e of list) if (!ev.has(e.id)) { ev.set(e.id, e); n++; } return n; }, async events(w) { return [...ev.values()].filter(e => e.wallet === w); }, _ev: ev, _st: st };
}
/* Postgres store (tables from migrations/007_ledger.sql). db = { query(sql, params) -> {rows} } */
export function createPgStore(db) {
  return { async getState(w) { const r = await db.query('SELECT state FROM ledger_sync WHERE wallet = $1', [w]); return r.rows[0] ? r.rows[0].state : null; },
    async saveState(w, s) { await db.query('INSERT INTO ledger_sync(wallet, state, updated_at) VALUES ($1, $2::jsonb, now()) ON CONFLICT (wallet) DO UPDATE SET state = EXCLUDED.state, updated_at = now()', [w, JSON.stringify(s)]); },
    async putEvents(list) { let n = 0; for (const e of list) { const r = await db.query('INSERT INTO ledger_events(id, chain, wallet, asset, kind, qty, sol, fee, ts, sig, cp, why) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (id) DO NOTHING', [e.id, e.chain, e.wallet, e.asset, e.kind, e.qty, e.sol || 0, e.fee || 0, e.time || null, e.sig, e.cp || null, e.why || null]); n += r.rowCount || 0; } return n; },
    async events(w) { const r = await db.query('SELECT id, chain, wallet, asset, kind, qty, sol, fee, ts AS time, sig, cp, why FROM ledger_events WHERE wallet = $1 ORDER BY ts, id', [w]); return r.rows.map(x => ({ ...x, qty: Number(x.qty), sol: Number(x.sol), fee: Number(x.fee), time: x.time == null ? null : Number(x.time) })); } };
}

export function createLedgerSync({ store, rpc, now = Date.now, pageSize = 100, maxTxPerRun = 300, maxRetries = 8, trackFromStart = false, log = () => {} }) {
  const running = new Set();
  async function ingest(wallet, sigs, s) {                        /* fetch + classify + store; returns {ok, failed} */
    let ok = 0;
    for (const sig of sigs) {
      if (!SIG.test(sig)) continue;
      let tx; try { tx = await rpc.tx(sig); } catch (e) { if (e && e.rateLimited) throw e; tx = undefined; s.err = String(e && e.message || e).slice(0, 120); }
      if (tx === undefined) { s.failed[sig] = (s.failed[sig] || 0) + 1; continue; }            /* provider error: retry later */
      if (tx === null) { s.failed[sig] = (s.failed[sig] || 0) + 1; s.err = 'transaction unavailable from provider'; continue; }   /* pruned / not yet finalized: retried, then reported as a gap (never silently skipped) */
      delete s.failed[sig];
      const evs = classifyTx(tx, wallet, sig); s.eventCount += await store.putEvents(evs); s.txCount++; ok++;
    }
    return ok;
  }
  async function run(wallet) {
    if (!ADDR.test(wallet)) throw new Error('bad_wallet');
    if (running.has(wallet)) return { skipped: true };
    running.add(wallet);
    try {
      const prior = await store.getState(wallet);
      const s = { ...emptyState(), ...(prior || {}) }; s.err = null; let budget = maxTxPerRun;
      /* retry epoch: signatures that ran out of attempts under an old provider limitation (version-1 transactions) get maxRetries more attempts, once per epoch. Their records and counters are kept, never deleted. */
      if (prior && Object.keys(s.failed || {}).length && (s.epoch || 0) < RETRY_EPOCH) { s.extra = (s.extra || 0) + maxRetries; s.epoch = RETRY_EPOCH; }
      /* r283 track-from-start: the first time a wallet is seen, its newest signature becomes the starting line and nothing older is ever read.
       * Only activity after that line is indexed (new trades from any app). Older holdings stay "holding, cost unknown". */
      if (trackFromStart && !prior) {
        const first = await rpc.signatures(wallet, { limit: 1 });
        s.newest = first && first[0] ? first[0].signature : null; s.before = null; s.done = true; s.startedAt = now(); s.mode = 'from-start';
        s.status = 'tracking'; s.updatedAt = now(); await store.saveState(wallet, s);
        return { wallet, status: 'tracking', done: true, txCount: 0, eventCount: 0, pendingRetries: 0, startedAt: s.startedAt };
      }
      /* 1. head: everything newer than the last run */
      if (s.newest) { const fresh = []; let before = null, hit = false;
        for (let g = 0; g < 50 && !hit; g++) { const page = await rpc.signatures(wallet, { before, limit: pageSize }); if (!page || !page.length) break;
          for (const x of page) { if (x.signature === s.newest) { hit = true; break; } fresh.push(x); } before = page[page.length - 1].signature; }
        await ingest(wallet, fresh.filter(x => !x.err).map(x => x.signature), s); if (fresh.length) s.newest = fresh[0].signature; }
      /* 1b. history of a wallet that was stored in track-from-start mode. Its original checkpoint (newest / before / done / mode / startedAt / status) is
       * NEVER rewritten. Older transactions are read with a separate cursor (s.hist) from the newest end backward; the small overlap with what the head
       * already indexed is harmless because events are unique by id. Only runs when full-history mode is on (trackFromStart false). */
      const histMode = !trackFromStart && s.mode === 'from-start';
      if (histMode && !s.hist) s.hist = { before: null, done: false, startedAt: now(), txCount: 0, status: 'partial' };
      if (histMode && !s.hist.done) {
        const h = s.hist;
        while (!h.done && budget > 0) {
          const page = await rpc.signatures(wallet, { before: h.before, limit: pageSize });
          if (!page || !page.length) { h.done = true; break; }
          const sigs = page.filter(x => !x.err).map(x => x.signature); budget -= sigs.length; const n = await ingest(wallet, sigs, s); h.txCount += n;
          h.before = page[page.length - 1].signature; s.updatedAt = now(); await store.saveState(wallet, s);   /* checkpoint every page: an interrupted run resumes at h.before */
        }
      }
      /* 2. retry failures */
      const retry = Object.keys(s.failed).filter(k => s.failed[k] < maxRetries + (s.extra || 0)); if (retry.length) { budget -= retry.length; await ingest(wallet, retry, s); }
      /* 3. backfill backward */
      while (!s.done && budget > 0) {
        const page = await rpc.signatures(wallet, { before: s.before, limit: pageSize });
        if (!page || !page.length) { s.done = true; break; }
        if (!s.newest) s.newest = page[0].signature;
        const sigs = page.filter(x => !x.err).map(x => x.signature); budget -= sigs.length; await ingest(wallet, sigs, s);
        s.before = page[page.length - 1].signature; s.updatedAt = now(); await store.saveState(wallet, s);   /* checkpoint every page: an interrupted run resumes here */
      }
      const stuck = Object.keys(s.failed).filter(k => s.failed[k] >= maxRetries + (s.extra || 0)).length;
      if (histMode) {   /* the original status ('tracking') is kept; the history has its own */
        s.hist.status = s.hist.done ? (stuck || Object.keys(s.failed).length ? 'complete-with-gaps' : 'complete') : 'partial'; s.stuck = stuck; s.updatedAt = now(); await store.saveState(wallet, s);
        return { wallet, status: s.hist.status, done: s.hist.done, txCount: s.txCount, eventCount: s.eventCount, pendingRetries: Object.keys(s.failed).length, history: true };
      }
      s.status = s.done ? (stuck || Object.keys(s.failed).length ? 'complete-with-gaps' : 'complete') : 'partial'; s.stuck = stuck; s.updatedAt = now(); await store.saveState(wallet, s);
      return { wallet, status: s.status, done: s.done, txCount: s.txCount, eventCount: s.eventCount, pendingRetries: Object.keys(s.failed).length };
    } catch (e) {
      if (e && e.rateLimited) {   /* provider said 'too many requests' even after the waits: nothing is marked failed, the cursor stays where it was, and the wallet is tried again later */
        const s = { ...emptyState(), ...(await store.getState(wallet).catch(() => null) || {}) }; s.status = 'partial'; s.err = 'rpc http 429'; s.updatedAt = now(); await store.saveState(wallet, s).catch(() => {});
        return { wallet, status: 'partial', rateLimited: true };
      }
      const s = { ...emptyState(), ...(await store.getState(wallet).catch(() => null) || {}) }; s.status = 'error'; s.err = String(e && e.message || e).slice(0, 160); s.updatedAt = now(); await store.saveState(wallet, s).catch(() => {}); log('ledger-sync', wallet.slice(0, 6), s.err);
      return { wallet, status: 'error', error: s.err };
    } finally { running.delete(wallet); }
  }
  return Object.freeze({ run, state: w => store.getState(w) });
}
