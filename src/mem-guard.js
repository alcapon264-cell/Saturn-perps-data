/* r-mem: memory guard. The service crashed with "JavaScript heap out of memory" 13 times in 7 days (Render 512 MB plan).
 * Caches register a trim function here; when the heap gets close to its limit every cache is trimmed instead of the process dying.
 * Read-only on everything else. */
import v8 from 'node:v8';
const trims = new Set();
export function registerTrim(fn) { if (typeof fn === 'function') trims.add(fn); return () => trims.delete(fn); }
export function trimAll(level = 1) { let n = 0; for (const f of trims) { try { n += Number(f(level)) || 0; } catch {} } return n; }
export function startMemGuard({ log = () => {}, everyMs = 15000, soft = 0.70, hard = 0.85 } = {}) {
  let last = 0;
  const tick = () => {
    const h = v8.getHeapStatistics(), used = h.used_heap_size / h.heap_size_limit;
    if (used < soft) return;
    const level = used >= hard ? 2 : 1, t = Date.now();
    if (level === 1 && t - last < 60000) return;
    last = t; const n = trimAll(level);
    log('mem-guard: heap ' + Math.round(used * 100) + '% of ' + Math.round(h.heap_size_limit / 1048576) + ' MB, trimmed ' + n + ' entries (level ' + level + ')');
  };
  const id = setInterval(tick, everyMs); if (id.unref) id.unref(); return () => clearInterval(id);
}
/* shared helper: drop expired entries from a {at, ttl} map, then the oldest until under the cap */
export function sweepMap(m, t, { cap = Infinity, keep = 0 } = {}) {
  let n = 0;
  for (const [k, e] of m) if (t - e.at > (e.ttl || 0) + keep) { m.delete(k); n++; }
  while (m.size > cap) { m.delete(m.keys().next().value); n++; }
  return n;
}
