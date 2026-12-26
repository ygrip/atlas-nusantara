import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { cleanupExpiredObservations, countActiveWarnings, readObservationCounts } from '../../cloudflare/query-efficiency.ts';

const now = Date.parse('2026-11-06T00:00:00.000Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function createDatabase() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE source_state (source_id TEXT PRIMARY KEY, next_due_at TEXT NOT NULL);
    CREATE TABLE observations (
      id TEXT PRIMARY KEY, source_id TEXT NOT NULL, kind TEXT NOT NULL, observed_at TEXT,
      expires_at TEXT, first_seen_at TEXT NOT NULL, last_seen_at TEXT, payload_json TEXT NOT NULL
    );
    CREATE INDEX observations_current_warning ON observations(source_id,last_seen_at,expires_at);
    CREATE INDEX observations_expiry ON observations(first_seen_at);
    CREATE INDEX observations_source ON observations(source_id, observed_at DESC);
    CREATE TABLE publications (key TEXT PRIMARY KEY,payload_json TEXT NOT NULL,generated_at TEXT NOT NULL,valid_until TEXT NOT NULL);
  `);
  const seen: string[] = [];
  function statement(sql: string, args: unknown[] = []) {
    return {
      bind(...values: unknown[]) { return statement(sql, values); },
      async first<T>() { seen.push(sql); return (sqlite.prepare(sql).get(...(args as never[])) ?? null) as T | null; },
      async all<T>() { seen.push(sql); return { results: sqlite.prepare(sql).all(...(args as never[])) as T[] }; },
      async run() { seen.push(sql); const result = sqlite.prepare(sql).run(...(args as never[])); return { meta: { changes: Number(result.changes) } }; }
    };
  }
  return { sqlite, seen, db: { prepare: (sql: string) => statement(sql) } as unknown as D1Database };
}
function insert(db: DatabaseSync, id: string, source: string, kind: string, first: number, observed: number | null, expiry: number | null, seen: number | null = null) {
  db.prepare('INSERT INTO observations (id,source_id,kind,first_seen_at,observed_at,expires_at,last_seen_at,payload_json) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, source, kind, new Date(first).toISOString(), observed === null ? null : new Date(observed).toISOString(), expiry === null ? null : new Date(expiry).toISOString(), seen === null ? null : new Date(seen).toISOString(), JSON.stringify({ id }));
}

test('historical counts are precomputed hourly, correctly include NULL dates and isolate source sets', async () => {
  const { sqlite, seen, db } = createDatabase();
  insert(sqlite, 'a', 'bmkg-nowcast', 'warning', now - DAY, now - DAY, now + HOUR, now);
  insert(sqlite, 'b', 'bmkg-nowcast', 'warning', now - 31 * DAY, now - DAY, now + HOUR, now);
  insert(sqlite, 'c', 'bmkg-earthquakes', 'earthquake', now - DAY, now - DAY, null);
  insert(sqlite, 'd', 'bmkg-nowcast', 'warning', now - DAY, now - 31 * DAY, now + HOUR, now);
  insert(sqlite, 'null-date', 'bmkg-nowcast', 'warning', now - DAY, null, null);
  insert(sqlite, 'old-null', 'bmkg-nowcast', 'warning', now - 31 * DAY, null, null);
  insert(sqlite, 'boundary', 'bmkg-nowcast', 'warning', now - 30 * DAY, now - 30 * DAY, null);
  insert(sqlite, 'other', 'unapproved', 'warning', now - DAY, now - DAY, null);
  const sources = ['bmkg-earthquakes', 'bmkg-nowcast'];
  const scans = () => seen.filter(sql => sql.includes('GROUP BY kind')).length;
  assert.deepEqual(await readObservationCounts(db, sources, now), { counts: { warning: 2, earthquake: 1, incident: 0, hazard: 0 }, asOf: new Date(now).toISOString() });
  assert.equal(scans(), 1);
  insert(sqlite, 'e', 'bmkg-nowcast', 'warning', now, now, now + HOUR, now);
  for (let minute = 5; minute < 60; minute += 5) {
    const snapshot = await readObservationCounts(db, [...sources].reverse(), now + minute * 60_000);
    assert.equal(snapshot.counts.warning, 2);
    assert.equal(snapshot.asOf, new Date(now).toISOString());
  }
  assert.equal(scans(), 1);
  assert.equal((await readObservationCounts(db, sources, now + HOUR)).counts.warning, 3);
  assert.equal(scans(), 2);
  assert.deepEqual((await readObservationCounts(db, ['bmkg-earthquakes'], now + HOUR)).counts, { warning: 0, earthquake: 1, incident: 0, hazard: 0 });
  assert.equal(scans(), 3);
  assert.equal((await readObservationCounts(db, [], now)).counts.warning, 0);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM publications WHERE key LIKE 'internal/observation-counts/%'").get()?.n, 2);
  const sql = seen.find(sql => sql.includes('GROUP BY kind'))!;
  const plan = sqlite.prepare('EXPLAIN QUERY PLAN ' + sql).all(...sources, new Date(now-30*DAY).toISOString(), new Date(now-30*DAY).toISOString(), ...sources, new Date(now-30*DAY).toISOString()) as Array<{detail:string}>;
  assert.ok(plan.some(row => row.detail.includes('observations_source (source_id=? AND observed_at>?)')), JSON.stringify(plan));
  assert.ok(plan.some(row => row.detail.includes('observations_source (source_id=? AND observed_at=?)')), JSON.stringify(plan));
});

test('overlapping refreshes share the previous snapshot instead of repeating a scan', async () => {
  const { sqlite, seen, db } = createDatabase();
  const sources = ['bmkg-nowcast'];
  await readObservationCounts(db, sources, now);
  insert(sqlite, 'a', sources[0], 'warning', now, now, now + 2*HOUR, now);
  const results = await Promise.all([readObservationCounts(db, sources, now + HOUR), readObservationCounts(db, sources, now + HOUR)]);
  assert.equal(seen.filter(sql => sql.includes('GROUP BY kind')).length, 2);
  assert.ok(results.some(result => result.counts.warning === 1));
  assert.equal((await readObservationCounts(db, sources, now + HOUR)).counts.warning, 1);
});

test('a failed count scan releases its lease and a later retry recovers', async () => {
  const { db } = createDatabase();
  const failing = { prepare(sql: string) {
    if (sql.includes('GROUP BY kind')) return { bind() { return { async all() { throw Error('simulated scan failure'); } }; } };
    return db.prepare(sql);
  } } as unknown as D1Database;
  await assert.rejects(readObservationCounts(failing, ['bmkg-nowcast'], now), /simulated scan failure/);
  assert.equal((await readObservationCounts(db, ['bmkg-nowcast'], now)).counts.warning, 0);
});

test('active warnings count only fresh current nowcast records using existing composite index', async () => {
  const { sqlite, db } = createDatabase();
  const lastSeen = now - 60_000;
  insert(sqlite, 'valid', 'bmkg-nowcast', 'warning', now - DAY, now - HOUR, now + HOUR, lastSeen);
  insert(sqlite, 'expired', 'bmkg-nowcast', 'warning', now - DAY, now - HOUR, now - 1, lastSeen);
  insert(sqlite, 'old-run', 'bmkg-nowcast', 'warning', now - DAY, now - HOUR, now + HOUR, now - 2 * HOUR);
  insert(sqlite, 'old-observed', 'bmkg-nowcast', 'warning', now - DAY, now - 40 * DAY, now + HOUR, lastSeen);
  insert(sqlite, 'earthquake', 'bmkg-nowcast', 'earthquake', now - DAY, now - HOUR, now + HOUR, lastSeen);
  insert(sqlite, 'other-source', 'another-provider', 'warning', now - DAY, now - HOUR, now + HOUR, lastSeen);
  assert.equal(await countActiveWarnings(db, new Date(lastSeen).toISOString(), now), 1);
  const plan = sqlite.prepare("EXPLAIN QUERY PLAN SELECT COUNT(*) FROM observations WHERE source_id = 'bmkg-nowcast' AND kind = 'warning' AND last_seen_at = ? AND expires_at > ? AND first_seen_at > ? AND (observed_at IS NULL OR observed_at > ?)")
    .all(new Date(lastSeen).toISOString(),new Date(now).toISOString(),new Date(now-30*DAY).toISOString(),new Date(now-30*DAY).toISOString()) as Array<{detail:string}>;
  assert.ok(plan.some(row => row.detail.includes('USING INDEX observations_current_warning')), JSON.stringify(plan));
});

test('retention cleanup runs once per day and preserves one-year history until due', async () => {
  const { sqlite, seen, db } = createDatabase();
  insert(sqlite, 'old-first', 'bmkg-nowcast', 'warning', now - 366 * DAY, now - 20 * DAY, null);
  insert(sqlite, 'old-observed', 'bmkg-nowcast', 'warning', now - DAY, now - 366 * DAY, null);
  insert(sqlite, 'keep', 'bmkg-nowcast', 'warning', now - 360 * DAY, now - 360 * DAY, null);
  assert.equal(await cleanupExpiredObservations(db, now), 2);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM observations').get()?.n, 1);
  assert.equal(await cleanupExpiredObservations(db, now + HOUR), 0);
  assert.equal(seen.filter(sql => sql.startsWith('DELETE FROM observations')).length, 1);
  assert.equal(await cleanupExpiredObservations(db, now + DAY), 0);
  assert.equal(seen.filter(sql => sql.startsWith('DELETE FROM observations')).length, 2);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM source_state WHERE source_id = ?').get('maintenance:observation-retention')?.n, 1);
});

test('an unsuccessful cleanup retries in five minutes instead of losing the next 24 hours', async () => {
  const { sqlite, db } = createDatabase();
  const failed = { prepare(sql: string) {
    if (sql.startsWith('DELETE FROM observations')) return { bind() { return { async run() { throw Error('simulated failure'); } }; } };
    return db.prepare(sql);
  } } as unknown as D1Database;
  await assert.rejects(cleanupExpiredObservations(failed, now), /simulated failure/);
  assert.equal(await cleanupExpiredObservations(db, now + 60_000), 0);
  assert.equal(await cleanupExpiredObservations(db, now + 5 * 60_000), 0);
  assert.equal(sqlite.prepare('SELECT next_due_at FROM source_state WHERE source_id = ?').get('maintenance:observation-retention')?.next_due_at, new Date(now + 5 * 60_000 + DAY).toISOString());
});
