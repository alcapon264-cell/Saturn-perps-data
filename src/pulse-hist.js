/* r249 Pulse history store. Rows are buffered in memory and written in batches; page() reads older rows for the "load more" scroll. Read-only market data. */
export function createPulseHist({ db, now = Date.now, setIntervalImpl = setInterval, clearIntervalImpl = clearInterval, log = () => {}, keepMs = 30 * 86400000 } = {}) {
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
  async function prune() { try { await db.query('DELETE FROM pulse_hist WHERE at < $1', [now() - keepMs]); } catch {} }
  return { record, flush, page, prune,
    start() { if (t1) return; t1 = setIntervalImpl(() => { flush().catch(() => {}); }, 5000); t2 = setIntervalImpl(() => { prune(); }, 3600000); for (const x of [t1, t2]) if (x && x.unref) x.unref(); },
    stop() { if (t1) clearIntervalImpl(t1); if (t2) clearIntervalImpl(t2); t1 = t2 = null; },
    stats: () => ({ buffered: buf.size, seen: seen.size }) };
}
