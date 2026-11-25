#!/usr/bin/env node
/**
 * One-time history migration: imports a jobs.json file (the local JSON store's format) into
 * the Neon production store, exactly once. Safe to run again with the same file — it checks
 * publisher_migrations for this file's sha256 and, if already recorded, prints the existing
 * counts and exits without touching the database again.
 *
 * Usage: node scripts/migrate-history.mjs <path-to-jobs.json>
 *
 * Never prints job content — only counts and the checksum.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadEnv } from '../src/config.mjs'
import { createNeonClient } from '../src/db/client.mjs'
import { createNeonJobStore } from '../src/jobs/neonStore.mjs'
import { sha256 } from '../src/util/misc.mjs'

/**
 * Core migration logic, independent of the CLI/DB wiring so it can be unit-tested with a fake
 * `sql`. `log` defaults to console.log; tests can pass a collector instead.
 */
export async function migrateHistory({ sql, filePath, log = console.log }) {
  const resolved = path.resolve(filePath)
  if (!fs.existsSync(resolved)) throw new Error(`File not found: ${resolved}`)

  const raw = fs.readFileSync(resolved, 'utf8')
  const checksum = sha256(raw)
  const sourceKey = path.basename(resolved)

  const existing = await sql`SELECT sha256, jobs_imported, removed_jobs_imported, imported_at FROM publisher_migrations WHERE source_key = ${sourceKey}`

  if (existing.length && existing[0].sha256 === checksum) {
    log(`Already imported "${sourceKey}" (sha256 ${checksum.slice(0, 12)}…) on ${existing[0].imported_at}.`)
    log(`jobs_imported=${existing[0].jobs_imported} removed_jobs_imported=${existing[0].removed_jobs_imported}`)
    log('Nothing to do (idempotent).')
    return { imported: false, ...existing[0] }
  }
  if (existing.length) {
    log(`A different "${sourceKey}" was imported before (sha256 ${existing[0].sha256.slice(0, 12)}…). This file has a different checksum (${checksum.slice(0, 12)}…) — importing it too. Already-present job ids are skipped either way.`)
  }

  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error('Not valid JSON.')
  }

  const store = createNeonJobStore(sql)
  const result = await store.importHistory(parsed)
  const removedCount = Array.isArray(parsed.removedJobs) ? parsed.removedJobs.length : 0

  await sql`
    INSERT INTO publisher_migrations (source_key, sha256, imported_at, jobs_imported, removed_jobs_imported)
    VALUES (${sourceKey}, ${checksum}, NOW(), ${result.added}, ${removedCount})
    ON CONFLICT (source_key) DO UPDATE SET sha256 = EXCLUDED.sha256, imported_at = EXCLUDED.imported_at, jobs_imported = EXCLUDED.jobs_imported, removed_jobs_imported = EXCLUDED.removed_jobs_imported
  `

  log(`Imported "${sourceKey}": added=${result.added} skipped=${result.skipped} removed_jobs_considered=${removedCount}`)
  return { imported: true, added: result.added, skipped: result.skipped, removedCount }
}

async function main() {
  const filePath = process.argv[2]
  if (!filePath) {
    console.error('Usage: node scripts/migrate-history.mjs <path-to-jobs.json>')
    process.exit(1)
  }
  loadEnv()
  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL is not set. Set it in tools/blog-publisher/.env or the environment.')
    process.exit(1)
  }
  const sql = createNeonClient(process.env.DATABASE_URL)
  await migrateHistory({ sql, filePath })
}

// Only run the CLI when this file is executed directly (`node scripts/migrate-history.mjs ...`),
// not when migrateHistory() is imported for tests.
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (isMain) {
  main().catch((err) => {
    console.error(`Migration failed: ${err.message}`)
    process.exit(1)
  })
}
