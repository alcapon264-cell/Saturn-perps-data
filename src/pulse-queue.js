/* r230 PULSE PUBLISHING QUEUE (backend). Qualifying activity (src/pulse-policy.js tokens; perps / stocks / predictions from src/pulse-act.js) is not published the moment
 * it happens. It is stored durably, and every cycle (default 3 minutes; 5 minutes when the backlog is large) publishes at most 3 posts.
 *  - nothing qualifying -> nothing is published; 1 or 2 qualify -> 1 or 2 are published. Nothing is ever made up to fill a batch.
 *  - ranking: 1 largest trades, 2 realized profit milestones, 3 unrealized profit milestones, 4 other; by size inside each class. The first posts go to the best
 *    event of each category (token / perp / stock / prediction) so no category starves the others; remaining slots follow the plain ranking.
 *  - events that did not make it stay queued for the next cycles; they expire only when older than maxAgeMs (stale news) - never because the cycle was full.
 *  - ids are idempotent: an event already queued or published (also before a restart) is ignored. The posts of a cycle are marked published in the store BEFORE they
 *    are sent, so a restart can neither publish them twice nor lose them (the recent posts are reloaded from the store and replayed to new clients).
 *  - enqueue() is synchronous memory work; the store is written in the background and never delays recording a transaction.
 * Pure of network and clock: store, now and timers are injected. */
export const CATS = ['token', 'perp', 'stock', 'prediction'];
const CLS_RANK = { trade: 1, realized: 2, unrealized: 3, other: 4 };
export const rankOf = e => CLS_RANK[e.cls] || 4;
const better = (a, b) => rankOf(a) - rankOf(b) || b.mag - a.mag || a.at - b.at || (a.id < b.id ? -1 : 1);

/* a verified Hyperliquid perp / stock trade or Polymarket prediction trade (src/pulse-act.js) as a queue event.
 * Ordinary trade: by its USD size. A close whose realized P&L (Hyperliquid's own closedPnl) is >= $500 is a realized profit milestone, whatever its size.
 * P&L that is only "since this trade" (a mark against the price now) is NOT a position profit and never creates a milestone. */
export const ACT_CAT = { perp: 'perp', stock: 'stock', predict: 'prediction' };
export function fromActivity(it, view = null) {
  if (!it || !ACT_CAT[it.kind] || typeof it.id !== 'string') return null;
  const build = x => { const real = Number(x.closedPnl) >= 500; return { cls: real ? 'realized' : 'trade', mag: real ? Number(x.closedPnl) : Number(x.usd) || 0, payload: { type: 'activity', item: x } }; };
  const first = build(view ? view() : it);
  return { id: 'pa_' + it.id, cat: ACT_CAT[it.kind], cls: first.cls, mag: first.mag, at: Number(it.at) > 0 ? Number(it.at) : Date.now(), payload: first.payload, refresh: view ? () => build(view()) : null };
}
export function selectBatch(events, { max = 3, minPerCat = 1 } = {}) {
  const sorted = [...events].sort(better), out = [], used = new Set();
  const first = new Set();
  for (const e of sorted) { if (out.length >= max) break; if (!first.has(e.cat) && out.length < max) { first.add(e.cat); out.push(e); used.add(e.id); } }   /* best of each category first, in ranking order */
  for (const e of sorted) { if (out.length >= max) break; if (!used.has(e.id)) { out.push(e); used.add(e.id); } }
  return out.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));       /* published in chronological order */
}

export function createMemoryPulseStore() {
  const m = new Map();
  return { async load({ keepPublished = 400 } = {}) { const all = [...m.values()]; return { queued: all.filter(x => x.status === 'queued').map(x => ({ ...x })), published: all.filter(x => x.status === 'published').sort((a, b) => b.at - a.at).slice(0, keepPublished).map(x => ({ ...x })) }; },
    async put(list) { const closed = []; for (const e of list) { const x = m.get(e.id); if (!x) m.set(e.id, { ...e, status: 'queued' }); else if (x.status !== 'queued') closed.push(e.id); } return closed; },   /* returns the ids the store already published / expired */
    async mark(ids, status, cycle, payloads = {}) { for (const id of ids) { const x = m.get(id); if (x) { x.status = status; x.cycle = cycle; if (payloads[id]) x.payload = payloads[id]; } } },
    _m: m };
}
/* Postgres store (migrations/008_pulse_queue.sql). db = { query(sql, params) -> {rows} } */
export function createPgPulseStore(db) {
  const row = r => ({ id: r.id, cat: r.cat, cls: r.cls, mag: Number(r.mag), at: Number(r.at), status: r.status, payload: r.payload, cycle: r.cycle == null ? null : Number(r.cycle) });
  return {
    async load({ keepPublished = 400 } = {}) {
      const q = await db.query("SELECT id, cat, cls, mag, at, status, payload, cycle FROM pulse_events WHERE status = 'queued' ORDER BY at, id LIMIT 6000");
      const p = await db.query("SELECT id, cat, cls, mag, at, status, payload, cycle FROM pulse_events WHERE status = 'published' ORDER BY at DESC, id LIMIT $1", [keepPublished]);
      return { queued: q.rows.map(row), published: p.rows.map(row) };
    },
    async put(list) { const dup = []; for (const e of list) { const r = await db.query("INSERT INTO pulse_events(id, cat, cls, mag, at, status, payload) VALUES ($1,$2,$3,$4,$5,'queued',$6::jsonb) ON CONFLICT (id) DO NOTHING RETURNING id", [e.id, e.cat, e.cls, e.mag, e.at, JSON.stringify(e.payload)]); if (!(r.rows && r.rows.length)) dup.push(e.id); }
      if (!dup.length) return [];
      const c = await db.query("SELECT id FROM pulse_events WHERE id = ANY($1) AND status <> 'queued'", [dup]); return c.rows.map(x => x.id); },   /* returns the ids the store already published / expired */
    async mark(ids, status, cycle, payloads = {}) { for (const id of ids) await db.query("UPDATE pulse_events SET status = $2, cycle = $3, payload = COALESCE($4::jsonb, payload), published_at = CASE WHEN $2 = 'published' THEN now() ELSE published_at END WHERE id = $1", [id, status, cycle, payloads[id] ? JSON.stringify(payloads[id]) : null]); },
  };
}

import { isAct } from './perp-pos.js';
const verified = (e, t = 0) => e.cat === 'perp' ? !!(e.payload && e.payload.item && isAct(e.payload.item.act)) : e.cat === 'prediction' ? !!(e.payload && e.payload.item && (e.payload.item.enr === 1 || t - e.at > 15 * 60000)) : true;   /* a prediction waits for its position lookup (or 15 minutes) so its P&L is the position's */
export function createPulseQueue({ store, now = Date.now, setTimeoutImpl = setTimeout, clearTimeoutImpl = clearTimeout, intervalMs = 180000, highIntervalMs = 300000, highBacklog = 40,
  maxPerCycle = 3, unverifiedMs = 20 * 60000, maxAgeMs = 3 * 3600000, maxQueued = 5000, keepPublished = 400, onPublish = () => {}, log = () => {}, metrics = null } = {}) {
  const inc = n => { try { metrics?.inc(n); } catch {} };
  const Q = new Map();                    /* id -> event waiting */
  const PUB = new Map();                  /* id -> published post (newest last): also the duplicate guard and the replay for new clients */
  const unsaved = [];                     /* events not yet written to the store */
  let started = false, timer = null, cycleNo = 0, lastCycleAt = 0, nextAt = 0, saving = null, running = false, curInterval = intervalMs;
  const stats = { enq: 0, dup: 0, published: 0, cycles: 0, empty: 0, expired: 0, evicted: 0, storeErr: 0, loaded: 0 };

  function enqueue(ev) {
    if (!ev || typeof ev.id !== 'string' || !ev.id || !CATS.includes(ev.cat) || !ev.payload) return false;
    if (Number(ev.at) > 0 && now() - Number(ev.at) > maxAgeMs) return false;                      /* already stale news (e.g. an old trade the data source returned again after a restart) */
    if (Q.has(ev.id) || PUB.has(ev.id)) { stats.dup++; inc('pulse_q_dup'); return false; }
    const e = { id: ev.id, cat: ev.cat, cls: CLS_RANK[ev.cls] ? ev.cls : 'other', mag: Number.isFinite(ev.mag) ? ev.mag : 0, at: Number(ev.at) > 0 ? Number(ev.at) : now(), payload: ev.payload, refresh: typeof ev.refresh === 'function' ? ev.refresh : null };
    Q.set(e.id, e); stats.enq++; inc('pulse_q_enq');
    if (Q.size > maxQueued) { let worst = null; for (const x of Q.values()) if (!worst || better(worst, x) < 0) worst = x; if (worst) { Q.delete(worst.id); stats.evicted++; if (worst.id === e.id) return false; } }   /* memory bound: only when over the cap, lowest ranked first */
    unsaved.push(e); if (started) flushStore();
    return true;
  }
  function flushStore() {
    if (saving || !unsaved.length) return saving;
    const batch = unsaved.splice(0, unsaved.length);
    saving = store.put(batch.map(({ refresh, ...x }) => x)).then(closed => { const done = new Set(closed || []); for (const e of batch) if (done.has(e.id)) { Q.delete(e.id); stats.dup++; inc('pulse_q_dup'); } })   /* the store already published it (before a restart): never again */
      .catch(e => { stats.storeErr++; unsaved.unshift(...batch); if (unsaved.length > 2000) unsaved.splice(0, unsaved.length - 2000); log('pulse-queue: store write failed', String(e && e.message || e).slice(0, 100)); }).finally(() => { saving = null; });
    return saving;
  }
  async function start() {
    if (started) return;
    let L; try { L = await store.load({ keepPublished }); } catch (e) { stats.storeErr++; log('pulse-queue: store load failed, running from memory', String(e && e.message || e).slice(0, 100)); L = { published: [], queued: [] }; }
    for (const p of L.published.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1))) PUB.set(p.id, p);
    for (const q of L.queued) if (!PUB.has(q.id) && !Q.has(q.id)) { Q.set(q.id, q); stats.loaded++; }
    cycleNo = Math.max(0, ...[...PUB.values()].map(p => p.cycle || 0));
    started = true; await flushStore(); schedule();
  }
  function schedule() { if (timer || !started) return; nextAt = now() + curInterval; timer = setTimeoutImpl(async () => { timer = null; try { await runCycle(); } catch (e) { log('pulse-queue: cycle failed', String(e && e.message || e).slice(0, 100)); } schedule(); }, curInterval); if (timer && timer.unref) timer.unref(); }
  async function runCycle() {
    if (running) return []; running = true;
    try {
      const t = now(); stats.cycles++; lastCycleAt = t;
      const dead = [], views = [];
      /* what is published is the event as the data says now; a perp is only published once its action (Open/Close Long/Short) is verified from the exchange's own fills, otherwise it waits (and expires after unverifiedMs) */
      for (const e of Q.values()) {
        let v = e; if (e.refresh) { try { const f = e.refresh(); if (f && f.payload) v = { ...e, payload: f.payload, cls: f.cls || e.cls, mag: Number.isFinite(f.mag) ? f.mag : e.mag }; } catch {} }
        const ok = verified(v, t);
        if (t - e.at > (ok ? maxAgeMs : unverifiedMs)) dead.push(e.id); else if (ok) views.push(v);
      }
      for (const id of dead) Q.delete(id);
      if (dead.length) { stats.expired += dead.length; await Promise.resolve(store.mark(dead, 'expired', null)).catch(() => {}); }
      for (let i = 0; i < 4 && (saving || unsaved.length); i++) { const n0 = unsaved.length; await flushStore(); if (unsaved.length >= n0 && n0) break; }   /* r767: stop retrying a store that is down */   /* what is about to be published must exist in the store */
      const cands = views;
      const pick = selectBatch(cands, { max: maxPerCycle });
      curInterval = highBacklog > 0 && Q.size - pick.length >= highBacklog ? highIntervalMs : intervalMs;
      if (!pick.length) { stats.empty++; return []; }
      cycleNo++;
      const posts = pick.map(e => ({ id: e.id, cat: e.cat, cls: e.cls, mag: e.mag, at: e.at, cycle: cycleNo, payload: { ...e.payload, cat: e.cat, id: e.id, cycle: cycleNo } }));
      const pl = {}; for (const p of posts) pl[p.id] = p.payload;
      try { await store.mark(posts.map(p => p.id), 'published', cycleNo, pl); } catch (e) { stats.storeErr++; log('pulse-queue: store mark failed, publishing from memory', String(e && e.message || e).slice(0, 100)); }   /* durable first when the store works; r767: a down database no longer stops Pulse */
      for (const p of posts) { Q.delete(p.id); PUB.set(p.id, p); }
      while (PUB.size > Math.max(keepPublished, 400)) PUB.delete(PUB.keys().next().value);
      stats.published += posts.length; inc('pulse_q_published');
      try { onPublish(posts, cycleNo); } catch (e) { log('pulse-queue: onPublish failed', String(e && e.message || e).slice(0, 100)); }
      return posts;
    } finally { running = false; }
  }
  const recent = (n = 150) => [...PUB.values()].slice(-n);
  return { enqueue, start, runCycle, recent, flush: () => flushStore(),
    stop() { if (timer) clearTimeoutImpl(timer); timer = null; started = false; },
    stats: () => ({ ...stats, queued: Q.size, kept: PUB.size, cycle: cycleNo, intervalMs: curInterval, lastCycleAt, nextAt, unsaved: unsaved.length }),
    _Q: Q, _PUB: PUB };
}
