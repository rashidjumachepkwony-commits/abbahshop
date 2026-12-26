CREATE TABLE IF NOT EXISTS cloud_sync_runs (
  run_id UUID PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('uploading', 'completed', 'failed')),
  expected_records INTEGER NOT NULL CHECK (expected_records >= 0),
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS cloud_sync_stage (
  run_id UUID NOT NULL REFERENCES cloud_sync_runs(run_id) ON DELETE CASCADE,
  table_name TEXT NOT NULL,
  record_id TEXT NOT NULL,
  payload JSONB NOT NULL,
  PRIMARY KEY (run_id, table_name, record_id)
);

CREATE TABLE IF NOT EXISTS cloud_records (
  table_name TEXT NOT NULL,
  record_id TEXT NOT NULL,
  payload JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (table_name, record_id)
);

CREATE TABLE IF NOT EXISTS cloud_change_events (
  event_id TEXT PRIMARY KEY,
  table_name TEXT NOT NULL,
  record_id TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('upsert', 'delete')),
  payload JSONB NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS cloud_records_table_updated_idx
  ON cloud_records(table_name, updated_at DESC);
CREATE INDEX IF NOT EXISTS cloud_change_events_occurred_idx
  ON cloud_change_events(occurred_at DESC);
