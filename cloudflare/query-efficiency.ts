import type { DatasetType } from '../src/lib/data/ingestion/schema.ts';

const DAY_MS = 86_400_000;
const COUNT_CACHE_MS = 60 * 60_000;
const COUNT_LEASE_MS = 2 * 60_000;
const COUNT_KEY = 'internal/observation-counts';
const MAINTENANCE_KEY = 'maintenance:observation-retention';
const TYPES: DatasetType[] = ['warning', 'earthquake', 'incident', 'hazard'];
export type ObservationCounts = Record<DatasetType, number>;
export interface ObservationCountSnapshot { counts: ObservationCounts; asOf: string }

function emptyCounts(): ObservationCounts {
  return { warning: 0, earthquake: 0, incident: 0, hazard: 0 };
}

function parseCachedCounts(value: string, sourceIds: string[]): ObservationCounts | undefined {
  try {
    const cached: unknown = JSON.parse(value);
    if (!cached || typeof cached !== 'object') return undefined;
    const { sources, counts } = cached as { sources?: unknown; counts?: unknown };
    if (!Array.isArray(sources) || sources.length !== sourceIds.length || sources.some((id, i) => id !== sourceIds[i])) return undefined;
    if (!counts || typeof counts !== 'object') return undefined;
    const values = counts as Record<string, unknown>;
    if (!TYPES.every(type => Number.isSafeInteger(values[type]) && (values[type] as number) >= 0)) return undefined;
    return Object.fromEntries(TYPES.map(type => [type, values[type]])) as ObservationCounts;
  } catch {
    return undefined;
  }
}

/** Materialize historical aggregates hourly. Active warnings retain their separate live query. */
export async function readObservationCounts(db: D1Database, sourceIds: string[], now: number): Promise<ObservationCountSnapshot> {
  const sources = [...new Set(sourceIds)].sort();
  const nowIso = new Date(now).toISOString();
  if (!sources.length) return { counts: emptyCounts(), asOf: nowIso };
  // A changed source approval must never reuse counts from a different set.
  const scope = sources.map(encodeURIComponent).join(',');
  const key = COUNT_KEY + '/' + scope;
  const leaseKey = 'maintenance:observation-counts:' + scope;
  type CachedRow = { payload_json: string; generated_at: string; valid_until: string };
  const lookup = () => db.prepare('SELECT payload_json, generated_at, valid_until FROM publications WHERE key = ?').bind(key).first<CachedRow>();
  function usable(row: CachedRow | null, graceMs = 0): ObservationCountSnapshot | undefined {
    if (!row) return undefined;
    const counts = parseCachedCounts(row.payload_json, sources);
    const age = now - Date.parse(row.generated_at);
    const expiry = Date.parse(row.valid_until);
    if (!counts || !Number.isFinite(age) || age < 0 || age >= COUNT_CACHE_MS + graceMs || !(expiry + graceMs > now)) return undefined;
    return { counts, asOf: row.generated_at };
  }
  const previous = await lookup();
  const ready = usable(previous);
  if (ready) return ready;

  // D1's atomic lease prevents overlapping scheduled invocations from doing the same large scan.
  const leaseUntil = new Date(now + COUNT_LEASE_MS).toISOString();
  const claim = await db.prepare('INSERT INTO source_state (source_id, next_due_at) VALUES (?, ?) ON CONFLICT(source_id) DO UPDATE SET next_due_at = excluded.next_due_at WHERE source_state.next_due_at <= ? RETURNING source_id')
    .bind(leaseKey, leaseUntil, nowIso).first<{ source_id: string }>();
  if (!claim) {
    // Only while a concurrent refresh is in flight, allow its previous same-scope count.
    const concurrent = usable(await lookup(), COUNT_LEASE_MS);
    if (concurrent) return concurrent;
    throw Error('Historical observation counts are being refreshed');
  }

  try {
    // A concurrent owner may have completed between our initial lookup and lease acquisition.
    const refreshed = usable(await lookup());
    if (refreshed) return refreshed;
    const cutoff = new Date(now - 30 * DAY_MS).toISOString();
    const filter = sources.map(() => '?').join(',');
    // The original OR predicate lets SQLite choose the source-only prefix of the warning
    // index and scan the whole retained archive. Disjoint ranges use observations_source
    // (source_id, observed_at) with both columns constrained, including NULL dates.
    const result = await db.prepare(
      'SELECT kind, COUNT(*) AS count FROM observations INDEXED BY observations_source WHERE source_id IN (' + filter + ') AND observed_at > ? AND first_seen_at > ? GROUP BY kind ' +
      'UNION ALL SELECT kind, COUNT(*) AS count FROM observations INDEXED BY observations_source WHERE source_id IN (' + filter + ') AND observed_at IS NULL AND first_seen_at > ? GROUP BY kind'
    ).bind(...sources, cutoff, cutoff, ...sources, cutoff).all<{ kind: DatasetType; count: number }>();
    const counts = emptyCounts();
    for (const row of result.results) if (TYPES.includes(row.kind)) counts[row.kind] += row.count;
    const expires = new Date(now + COUNT_CACHE_MS).toISOString();
    await db.prepare('INSERT INTO publications (key, payload_json, generated_at, valid_until) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET payload_json = excluded.payload_json, generated_at = excluded.generated_at, valid_until = excluded.valid_until WHERE excluded.generated_at >= publications.generated_at')
      .bind(key, JSON.stringify({ sources, counts }), nowIso, expires).run();
    return { counts, asOf: nowIso };
  } finally {
    // Never clear a newer owner's lease after a long-running query.
    await db.prepare('UPDATE source_state SET next_due_at = ? WHERE source_id = ? AND next_due_at = ?')
      .bind(nowIso, leaseKey, leaseUntil).run();
  }
}

/** Existing (source_id, last_seen_at, expires_at) index makes this a selective lookup. */
export async function countActiveWarnings(db: D1Database, lastSuccessAt: string, now: number): Promise<number> {
  const nowIso = new Date(now).toISOString();
  const cutoff = new Date(now - 30 * DAY_MS).toISOString();
  const result = await db.prepare("SELECT COUNT(*) AS count FROM observations WHERE source_id = 'bmkg-nowcast' AND kind = 'warning' AND last_seen_at = ? AND expires_at > ? AND first_seen_at > ? AND (observed_at IS NULL OR observed_at > ?)")
    .bind(lastSuccessAt, nowIso, cutoff, cutoff).first<{ count: number }>();
  return result?.count ?? 0;
}

/** Once-daily archive retention, with an atomic lease across overlapping scheduler invocations. */
export async function cleanupExpiredObservations(db: D1Database, now: number): Promise<number> {
  const nowIso = new Date(now).toISOString();
  const nextDue = new Date(now + DAY_MS).toISOString();
  const claim = await db.prepare('INSERT INTO source_state (source_id, next_due_at) VALUES (?, ?) ON CONFLICT(source_id) DO UPDATE SET next_due_at = excluded.next_due_at WHERE source_state.next_due_at <= ? RETURNING source_id')
    .bind(MAINTENANCE_KEY, nextDue, nowIso).first<{ source_id: string }>();
  if (!claim) return 0;
  try {
    const cutoff = new Date(now - 365 * DAY_MS).toISOString();
    const result = await db.prepare('DELETE FROM observations WHERE first_seen_at <= ? OR (observed_at IS NOT NULL AND observed_at <= ?)')
      .bind(cutoff, cutoff).run();
    return result.meta.changes;
  } catch (error) {
    // Do not postpone an unsuccessful cleanup for a full day.
    await db.prepare('UPDATE source_state SET next_due_at = ? WHERE source_id = ? AND next_due_at = ?')
      .bind(new Date(now + 5 * 60_000).toISOString(), MAINTENANCE_KEY, nextDue).run();
    throw error;
  }
}
