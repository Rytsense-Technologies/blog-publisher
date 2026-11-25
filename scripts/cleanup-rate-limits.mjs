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
 * cleanup" in DEPLOY-VERCEL.md for how to schedule it (Vercel Cron Jobs, a GitHub Actions
 * scheduled workflow, cron(1), or just running it by hand occasionally — the table only grows
 * slowly, so there's no urgency). Safe to run at any time, repeatedly, and from more than one
 * place at once — it only ever deletes rows strictly older than `maxAgeHours`.
 *
 * Usage: node scripts/cleanup-rate-limits.mjs [--max-age-hours=2] [--batch-size=1000]
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadEnv } from '../src/config.mjs'
import { createNeonClient } from '../src/db/client.mjs'

/**
 * Deletes rows older than `maxAgeHours`, in bounded batches (never one unbounded DELETE that
 * could scan/lock an unexpectedly large number of rows if cleanup hasn't run in a while).
 * Independent of the CLI/DB wiring so it can be unit-tested with a fake `sql`.
 */
export async function cleanupRateLimits({ sql, maxAgeHours = 2, batchSize = 1000, log = console.log }) {
  const cutoff = new Date(Date.now() - maxAgeHours * 60 * 60 * 1000).toISOString()
  let totalDeleted = 0
  for (;;) {
    const deleted = await sql.query(
      `DELETE FROM publisher_rate_limits
       WHERE (key, window_start) IN (
         SELECT key, window_start FROM publisher_rate_limits WHERE window_start < $1 LIMIT $2
       )
       RETURNING key`,
      [cutoff, batchSize],
    )
    totalDeleted += deleted.length
    if (deleted.length < batchSize) break
  }
  log(`Deleted ${totalDeleted} expired publisher_rate_limits row(s) older than ${cutoff}.`)
  return { deleted: totalDeleted }
}

async function main() {
  loadEnv()
  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL is not set. Set it in .env or the environment.')
    process.exit(1)
  }
  const arg = (name, fallback) => {
    const found = process.argv.find((a) => a.startsWith(`--${name}=`))
    return found ? Number(found.slice(found.indexOf('=') + 1)) : fallback
  }
  const sql = createNeonClient(process.env.DATABASE_URL)
  await cleanupRateLimits({ sql, maxAgeHours: arg('max-age-hours', 2), batchSize: arg('batch-size', 1000) })
}

// Only run the CLI when this file is executed directly, not when cleanupRateLimits() is
// imported for tests — same convention as scripts/migrate-history.mjs.
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (isMain) {
  main().catch((err) => {
    console.error(`Cleanup failed: ${err.message}`)
    process.exit(1)
  })
}
