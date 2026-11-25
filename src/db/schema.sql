CREATE TABLE IF NOT EXISTS publisher_jobs (
  id UUID PRIMARY KEY,
  status TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ,
  payload JSONB NOT NULL
);

CREATE INDEX IF NOT EXISTS publisher_jobs_status_idx
  ON publisher_jobs (status);

CREATE INDEX IF NOT EXISTS publisher_jobs_created_at_idx
  ON publisher_jobs (created_at DESC);

CREATE TABLE IF NOT EXISTS publisher_removed_jobs (
  id UUID NOT NULL,
  removed_at TIMESTAMPTZ NOT NULL,
  payload JSONB NOT NULL,
  PRIMARY KEY (id, removed_at)
);

CREATE INDEX IF NOT EXISTS publisher_removed_jobs_removed_at_idx
  ON publisher_removed_jobs (removed_at DESC);

CREATE TABLE IF NOT EXISTS publisher_migrations (
  source_key TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL,
  imported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  jobs_imported INTEGER NOT NULL DEFAULT 0,
  removed_jobs_imported INTEGER NOT NULL DEFAULT 0
);
