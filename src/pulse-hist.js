/* r249 Pulse history store. Rows are buffered in memory and written in batches; page() reads older rows for the "load more" scroll. Read-only market data. */
export function createPulseHist({ db, now = Date.now, setIntervalImpl = setInterval, clearIntervalImpl = clearInterval, log = () => {}, keepMs = Math.max(1, Number(process.env.PULSE_HIST_DAYS) || 2) * 86400000 } = {}) {
  const buf = new Map();      /* id -> row waiting to be written */
  const seen = new Map();     /* id -> 1 plain / 2 enriched (already written) */
  let t1 = null, t2 = null, busy = false;
  function record(id, kind, at, payload, rank = 1) {
    if (!id || !(at > 0) || (seen.get(id) || 0) >= rank) return;
    buf.set(id, { id: String(id).slice(0, 200), kind: String(kind).slice(0, 20), at: Math.floor(at), payload, rank });
  }
  async function flush() {
    if (busy || !db || !buf.size) return; busy = true;
    const rows = [...buf.values()].slice(0, 500); for (const r of rows) buf.delete(r.id);
    try {
      const v = [], p = [];
      rows.forEach((r, i) => { v.push(`($${i * 4 + 1},$${i * 4 + 2},$${i * 4 + 3},$${i * 4 + 4}::jsonb)`); p.push(r.id, r.kind, r.at, JSON.stringify(r.payload)); });
      await db.query(`INSERT INTO pulse_hist (id,kind,at,payload) VALUES ${v.join(',')} ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload`, p);
      for (const r of rows) { seen.set(r.id, r.rank); if (seen.size > 60000) seen.delete(seen.keys().next().value); }
    } catch (e) { for (const r of rows) if (!buf.has(r.id)) buf.set(r.id, r); log('pulse-hist: write failed ' + String(e && e.message || e).slice(0, 100)); }
    busy = false;
  }
  async function page({ before = 0, limit = 100, kind = null } = {}) {
    limit = Math.max(1, Math.min(300, limit | 0 || 100)); before = Number(before) > 0 ? Number(before) : now() + 60000;
    const r = kind ? await db.query('SELECT payload FROM pulse_hist WHERE at < $1 AND kind = $2 ORDER BY at DESC LIMIT $3', [before, kind, limit])
                   : await db.query('SELECT payload FROM pulse_hist WHERE at < $1 ORDER BY at DESC LIMIT $2', [before, limit]);
    return r.rows.map(x => x.payload);
  }
  /* r1107b: delete old rows in small batches (the single big DELETE kept hitting the statement timeout, so history piled up to 24 GB).
     Each run removes up to MAXB batches of BATCH rows; it runs every 2 minutes until nothing old is left. */
  let pruning = false;
  async function prune() {
    if (pruning || !db) return; pruning = true;
    try {
      const BATCH = 3000, MAXB = 40; let total = 0;
      for (let i = 0; i < MAXB; i++) {
        const r = await db.query('DELETE FROM pulse_hist WHERE id IN (SELECT id FROM pulse_hist WHERE at < $1 ORDER BY at LIMIT $2)', [now() - keepMs, BATCH]);
        const n = (r && (r.rowCount != null ? r.rowCount : (r.rows && r.rows.length))) || 0; total += n;
        if (n < BATCH) break;
        await new Promise(res => setTimeout(res, 150));
      }
      if (total) log('pulse-hist: pruned ' + total);
    } catch (e) { log('pulse-hist: prune failed ' + String(e && e.message || e).slice(0, 100)); }
    pruning = false;
  }
  return { record, flush, page, prune,
    start() { if (t1) return; t1 = setIntervalImpl(() => { flush().catch(() => {}); }, 5000); t2 = setIntervalImpl(() => { prune(); }, 120000); for (const x of [t1, t2]) if (x && x.unref) x.unref(); },
    stop() { if (t1) clearIntervalImpl(t1); if (t2) clearIntervalImpl(t2); t1 = t2 = null; },
    stats: () => ({ buffered: buf.size, seen: seen.size }) };
}
