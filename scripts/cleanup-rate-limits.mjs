#!/usr/bin/env node
/**
 * Deletes expired rows from publisher_rate_limits (src/db/schema.sql) — one row accumulates per
 * (key, window) the Neon-backed rate limiter (src/server/neonRateLimit.mjs) sees, and nothing
 * ever removes an old one once its window has passed. This used to run inline, probabilistically,
 * inside allow() itself — moved out because that work was fired without being awaited, and a
 * Vercel function instance can be frozen right after its response is sent, so there was no real
 * guarantee it ever completed; awaiting it inline instead would have added latency to rate-limit
 * decisions for a concern unrelated to the decision itself.
 *
 * This script is NOT run automatically by anything in this repo and is NOT wired into
 * vercel.json — running it periodically is an operator decision. See "Running the rate-limit
 * cleanup" in DEPLOY-VERCEL.md for how to schedule it.
 *
 * SAFETY (this is a destructive script — it deletes rows):
 *  - It never reads this project's local .env file — nothing in this file imports or invokes
 *    that loader. DATABASE_URL must be supplied explicitly in the environment the process actually
 *    runs with (e.g. prefixed on the command line, or a CI secret), checked before anything else
 *    runs, including before a Neon client is ever constructed.
 *  - Running it requires an explicit --yes flag, checked at the same point, for the same reason:
 *    this is meant to be a deliberate action, not something that happens by a missing flag going
 *    unnoticed.
 *  - Both checks happen before any database connection is attempted, and the script exits 1
 *    immediately if either is missing.
 *  - Before deleting anything, it prints the target's host and database name (parsed from the
 *    connection string) — never the credentials or the connection string itself.
 *
 * Usage:
 *   DATABASE_URL=<...> node scripts/cleanup-rate-limits.mjs --yes [--max-age-hours=2] [--batch-size=1000] [--max-batches=100]
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createNeonClient } from '../src/db/client.mjs'

/**
 * Deletes rows older than `maxAgeHours`, in bounded batches (never one unbounded DELETE that
 * could scan/lock an unexpectedly large number of rows). `maxBatches` additionally bounds the
 * *total* amount of work one invocation will do — if there's a huge backlog, this stops cleanly
 * at the limit and reports a truncated result instead of running indefinitely; running the
 * script again picks up exactly where it left off (the WHERE clause is always "still older than
 * the cutoff", so nothing is lost or skipped between runs).
 *
 * Independent of the CLI/DB wiring so it can be unit-tested with a fake `sql`.
 */
export async function cleanupRateLimits({ sql, maxAgeHours = 2, batchSize = 1000, maxBatches = 100, log = console.log }) {
  const cutoff = new Date(Date.now() - maxAgeHours * 60 * 60 * 1000).toISOString()
  let totalDeleted = 0
  let batches = 0
  let truncated = false
  while (batches < maxBatches) {
    const deleted = await sql.query(
      `DELETE FROM publisher_rate_limits
       WHERE (key, window_start) IN (
         SELECT key, window_start FROM publisher_rate_limits WHERE window_start < $1 LIMIT $2
       )
       RETURNING key`,
      [cutoff, batchSize],
    )
    batches++
    totalDeleted += deleted.length
    if (deleted.length < batchSize) break
    if (batches >= maxBatches) {
      truncated = true
      break
    }
  }
  log(
    `Deleted ${totalDeleted} expired publisher_rate_limits row(s) older than ${cutoff} across ${batches} batch(es).` +
      (truncated ? ` Stopped at --max-batches=${maxBatches} — run again to continue with the rest.` : ''),
  )
  return { deleted: totalDeleted, batches, truncated }
}

/** Host + database name only — never credentials, never the connection string itself. */
export function describeTarget(connectionString) {
  const u = new URL(connectionString)
  return { host: u.host, dbName: u.pathname.replace(/^\//, '') }
}

/**
 * Everything that must be true before this destructive script is allowed to touch a database —
 * checked with no dependency on this project's own .env loader, so there is no path by which
 * .env can silently supply the target. Pure and synchronous; independently testable.
 */
export function checkCleanupPreconditions({ env = process.env, argv = process.argv.slice(2) } = {}) {
  if (!env.DATABASE_URL) {
    return { ok: false, reason: 'DATABASE_URL must be set explicitly in the environment running this process (this script never reads .env). Refusing to proceed.' }
  }
  if (!argv.includes('--yes')) {
    return { ok: false, reason: 'Refusing to run without --yes — required to confirm a non-interactive destructive run.' }
  }
  return { ok: true, url: env.DATABASE_URL }
}

async function main() {
  const check = checkCleanupPreconditions()
  if (!check.ok) {
    console.error(check.reason)
    process.exit(1)
  }
  const target = describeTarget(check.url)
  console.log(`Target database: ${target.host}/${target.dbName}`)

  const arg = (name, fallback) => {
    const found = process.argv.find((a) => a.startsWith(`--${name}=`))
    return found ? Number(found.slice(found.indexOf('=') + 1)) : fallback
  }
  const sql = createNeonClient(check.url)
  await cleanupRateLimits({
    sql,
    maxAgeHours: arg('max-age-hours', 2),
    batchSize: arg('batch-size', 1000),
    maxBatches: arg('max-batches', 100),
  })
}

// Only run the CLI when this file is executed directly, not when cleanupRateLimits() or
// checkCleanupPreconditions() are imported for tests — same convention as migrate-history.mjs.
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (isMain) {
  main().catch((err) => {
    console.error(`Cleanup failed: ${err.message}`)
    process.exit(1)
  })
}
