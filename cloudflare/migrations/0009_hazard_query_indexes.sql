-- Replace the two overlapping hazard indexes rather than add more write amplification.
-- Global newest-first projection, with a stable tie break.
CREATE INDEX IF NOT EXISTS hazard_events_recent ON hazard_events(occurred_at DESC, id DESC);
-- Per-source event retention and CAP membership lookups.
CREATE INDEX IF NOT EXISTS hazard_events_source_kind_date ON hazard_events(source_id, kind, occurred_at DESC);
DROP INDEX IF EXISTS hazard_events_source;
DROP INDEX IF EXISTS hazard_events_kind;
