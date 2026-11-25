/**
 * Opt-in integration suite against a REAL Postgres (Neon) database — everything else in this
 * repo's test suite runs against the hand-rolled fake in fixtures/fakeSql.mjs, which cannot
 * prove genuine network-level concurrency safety (see the production-readiness review's note on
 * this exact gap for store.claim()). This file closes that gap, but only runs when explicitly
 * configured — see "Running this suite" in DEPLOY-VERCEL.md.
 *
 * Safety (see fixtures/testDatabaseSafety.mjs for the actual checks):
 *  - Requires TEST_DATABASE_URL. Never falls back to DATABASE_URL.
 *  - Refuses to run if TEST_DATABASE_URL equals DATABASE_URL, or if its database name doesn't
 *    look like a test database (unless TEST_DATABASE_ALLOW_UNSAFE=true is explicitly set).
 *  - Every row this suite creates is tracked and deleted in afterAll, by exact id/key — never a
 *    blanket DELETE. Cleanup runs even if a test fails (afterAll still runs).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { createNeonClient } from '../src/db/client.mjs'
import { createNeonJobStore } from '../src/jobs/neonStore.mjs'
import { createNeonRateLimiter } from '../src/server/neonRateLimit.mjs'
import { checkTestDatabaseUrl } from './fixtures/testDatabaseSafety.mjs'

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL
const gate = checkTestDatabaseUrl({
  testUrl: TEST_DATABASE_URL,
  productionUrl: process.env.DATABASE_URL,
  allowUnsafe: process.env.TEST_DATABASE_ALLOW_UNSAFE === 'true',
})
// checkTestDatabaseUrl() throws (failing this file loudly) for anything unsafe — reaching this
// line means either TEST_DATABASE_URL is absent (gate.run === false → skip below) or it passed
// every safety check.
if (!gate.run) console.log(`[neonIntegration] skipped: ${gate.reason}`)

describe.skipIf(!gate.run)(`Neon integration (real database: ${gate.dbName})`, () => {
  let sql
  let store
  const createdJobIds = []
  const rateLimitKeys = []
  const RUN_MARKER = `__integration_test_${crypto.randomUUID()}__`

  beforeAll(async () => {
    sql = createNeonClient(TEST_DATABASE_URL)
    store = createNeonJobStore(sql)

    // Create/verify the schema — every statement is CREATE ... IF NOT EXISTS, safe to re-run.
    const schemaSql = fs.readFileSync(path.resolve(import.meta.dirname, '../src/db/schema.sql'), 'utf8')
    const statements = schemaSql.split(';').map((s) => s.trim()).filter(Boolean)
    for (const statement of statements) await sql.query(statement)
  }, 30000)

  afterAll(async () => {
    if (!sql) return
    // Delete only what this run created, by exact id/key — never a blanket DELETE. Each
    // statement is independent so one failing doesn't stop the rest from being attempted.
    for (const id of createdJobIds) {
      await sql.query('DELETE FROM publisher_jobs WHERE id = $1', [id]).catch(() => {})
      await sql.query('DELETE FROM publisher_removed_jobs WHERE id = $1', [id]).catch(() => {})
    }
    for (const key of rateLimitKeys) {
      await sql.query('DELETE FROM publisher_rate_limits WHERE key = $1', [key]).catch(() => {})
    }
    await sql.query('DELETE FROM publisher_migrations WHERE source_key = $1', [RUN_MARKER]).catch(() => {})
  }, 30000)

  /** Creates a job via the real store and tracks it for cleanup, regardless of how the test ends. */
  async function trackedJob(fields = {}) {
    const job = await store.create({ title: RUN_MARKER, ...fields })
    createdJobIds.push(job.id)
    return job
  }

  it('creates and retrieves a job', async () => {
    const job = await trackedJob({ title: `${RUN_MARKER} create` })
    expect(job.status).toBe('importing')
    const fetched = await store.get(job.id)
    expect(fetched).toMatchObject({ id: job.id, status: 'importing', title: `${RUN_MARKER} create` })
  })

  it('updates a job', async () => {
    const job = await trackedJob()
    const updated = await store.update(job.id, { status: 'ready' })
    expect(updated.status).toBe('ready')
    expect((await store.get(job.id)).status).toBe('ready')
  })

  it('claims a job atomically, and refuses a second claim against the now-changed status', async () => {
    const job = await trackedJob()
    await store.update(job.id, { status: 'ready' })
    const claimed = await store.claim(job.id, ['ready'], { status: 'publishing' })
    expect(claimed.status).toBe('publishing')
    const refused = await store.claim(job.id, ['ready'], { status: 'publishing' })
    expect(refused).toBeNull()
  })

  it('two genuinely concurrent claim attempts for the same job: real Postgres row-locking lets exactly one through', async () => {
    const job = await trackedJob()
    await store.update(job.id, { status: 'ready' })
    const results = await Promise.all([
      store.claim(job.id, ['ready'], { status: 'publishing' }),
      store.claim(job.id, ['ready'], { status: 'publishing' }),
    ])
    expect(results.filter((r) => r !== null)).toHaveLength(1)
    expect(results.filter((r) => r === null)).toHaveLength(1)
    expect((await store.get(job.id)).status).toBe('publishing')
  })

  it('removes a job and records its audit entry, atomically', async () => {
    const job = await trackedJob({ slug: 'integration-slug', region: 'us' })
    const removed = await store.remove(job.id, { removedBy: 'integration-test' })
    expect(removed.id).toBe(job.id)
    expect(await store.get(job.id)).toBeNull()
    const [row] = await sql.query('SELECT payload FROM publisher_removed_jobs WHERE id = $1', [job.id])
    expect(row.payload).toMatchObject({ id: job.id, removedBy: 'integration-test', slug: 'integration-slug', region: 'us' })
  })

  it('sql.transaction() genuinely rolls back every statement when one fails — the atomicity remove() depends on', async () => {
    // remove()'s own internal timestamp (new Date().toISOString()) isn't injectable from outside,
    // so we can't precisely force ITS second statement to collide. Instead this tests the
    // underlying guarantee remove() relies on directly: two inserts in one transaction, the
    // second a deliberate primary-key collision with the first — if Neon's transaction() is
    // truly atomic, NEITHER lands, not just the second.
    const id = crypto.randomUUID()
    createdJobIds.push(id)
    const now = new Date().toISOString()
    await expect(
      sql.transaction([
        sql`INSERT INTO publisher_jobs (id, status, created_at, updated_at, payload) VALUES (${id}, 'importing', ${now}, ${now}, ${'{}'}::jsonb)`,
        sql`INSERT INTO publisher_jobs (id, status, created_at, updated_at, payload) VALUES (${id}, 'importing', ${now}, ${now}, ${'{}'}::jsonb)`, // same id again: primary-key violation
      ]),
    ).rejects.toThrow()
    expect(await store.get(id)).toBeNull() // the FIRST insert did not persist either — true rollback, not a partial commit
  })

  describe('importHistory()', () => {
    it('adds a new job once, and skips it on a second (sequential) call — the actual migrate-history.mjs usage pattern', async () => {
      const id = crypto.randomUUID()
      createdJobIds.push(id)
      const job = { id, createdAt: new Date().toISOString(), status: 'sanity_published', title: RUN_MARKER }
      expect(await store.importHistory({ jobs: { [id]: job } })).toEqual({ added: 1, skipped: 0 })
      expect(await store.importHistory({ jobs: { [id]: job } })).toEqual({ added: 0, skipped: 1 })
    })

    it('never resurrects a job already recorded as removed, against the real database', async () => {
      const job = await trackedJob()
      await store.remove(job.id, { removedBy: 'integration-test' })
      const result = await store.importHistory({ jobs: { [job.id]: { id: job.id, createdAt: job.createdAt, status: 'sanity_published' } } })
      expect(result).toEqual({ added: 0, skipped: 1 })
      expect(await store.get(job.id)).toBeNull()
    })

    it('KNOWN LIMITATION: two concurrent importHistory() calls for the SAME new id are not guaranteed race-free', async () => {
      // importHistory()'s insert has no ON CONFLICT clause (unlike store.create(), whose ids are
      // always fresh) — it does a "SELECT 1 ... WHERE id = X" existence check, then a plain
      // INSERT, as two separate, unguarded statements. The real usage pattern (migrate-history.mjs,
      // run once by a human) is sequential, which the test above already proves is safe. This
      // test documents what happens when that assumption is violated: it does NOT assert a
      // specific fulfilled/rejected split, because the real outcome depends on network timing for
      // two concurrent HTTP round trips and this repo makes no promise about which one "wins".
      // What must always hold, and what we do assert: no duplicate row ever ends up persisted.
      const id = crypto.randomUUID()
      createdJobIds.push(id)
      const job = { id, createdAt: new Date().toISOString(), status: 'sanity_published', title: RUN_MARKER }
      const attempt = () => store.importHistory({ jobs: { [id]: job } })
      const results = await Promise.allSettled([attempt(), attempt()])
      const matching = (await store.list()).filter((j) => j.id === id)
      expect(matching.length).toBeLessThanOrEqual(1)
      if (results.some((r) => r.status === 'rejected')) {
        // Expected and acceptable for this known limitation — recorded for visibility, not failed.
        // eslint-disable-next-line no-console
        console.log('[known limitation observed] concurrent importHistory() for a new id: one call rejected —', results.find((r) => r.status === 'rejected').reason?.message)
      }
    })
  })

  describe('rate limiter', () => {
    it('allows up to the limit and rejects beyond it, against the real database', async () => {
      const key = `${RUN_MARKER}:single`
      rateLimitKeys.push(key)
      const limiter = createNeonRateLimiter(sql, { limit: 3, windowMs: 60000 })
      expect(await limiter.allow(key)).toBe(true)
      expect(await limiter.allow(key)).toBe(true)
      expect(await limiter.allow(key)).toBe(true)
      expect(await limiter.allow(key)).toBe(false)
    })

    it('genuinely concurrent increments for the same key cannot push the allowed count past the limit', async () => {
      const key = `${RUN_MARKER}:concurrent`
      rateLimitKeys.push(key)
      const limiter = createNeonRateLimiter(sql, { limit: 3, windowMs: 60000 })
      const results = await Promise.all(Array.from({ length: 8 }, () => limiter.allow(key)))
      expect(results.filter(Boolean)).toHaveLength(3)
      expect(results.filter((r) => !r)).toHaveLength(5)
      const [row] = await sql.query('SELECT count FROM publisher_rate_limits WHERE key = $1', [key])
      expect(row.count).toBe(8) // every attempt was still counted, even the rejected ones
    })
  })
})
