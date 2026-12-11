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

-- Fixed-window rate limiting shared across serverless instances (Vercel): one row per
-- (key, window) pair, incremented atomically. `key` is "<bucket>:<ip-or-user>", matching the
-- in-memory limiter's key shape in src/server/rateLimit.mjs.
CREATE TABLE IF NOT EXISTS publisher_rate_limits (
  key TEXT NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  count INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (key, window_start)
);

CREATE INDEX IF NOT EXISTS publisher_rate_limits_window_start_idx
  ON publisher_rate_limits (window_start);

-- Publishing reservations (src/jobs/neonStore.mjs reserve/renewReservation/releaseReservation):
-- at most one job at a time may publish to a canonical post URL. `key` is
-- "post:<region>:<slug>", `owner` the job id. A row is free to take over once expires_at has
-- passed (a crashed publish never blocks a URL forever). Additive and idempotent: safe to apply
-- to an existing database before deploying the code that uses it.
CREATE TABLE IF NOT EXISTS publisher_reservations (
  key TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  acquired_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);
