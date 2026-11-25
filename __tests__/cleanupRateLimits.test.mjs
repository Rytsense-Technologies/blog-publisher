/**
 * M4: expired publisher_rate_limits rows used to be cleaned up inline, probabilistically, inside
 * allow() itself, fired without being awaited (src/server/neonRateLimit.mjs). Moved to this
 * standalone, operator-run script instead — see that file's doc comment and "Running the
 * rate-limit cleanup" in DEPLOY-VERCEL.md.
 *
 * M-1: adds maxBatches, bounding the *total* work one invocation will do, not just each
 * statement.
 *
 * H-1: this is a destructive script. checkCleanupPreconditions() is the gate that stops it from
 * running against whatever DATABASE_URL happens to be sitting in this project's local .env —
 * tested with explicit, fully-controlled env/argv objects so none of these tests ever touch
 * process.env.DATABASE_URL or a real database.
 */
import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { cleanupRateLimits, checkCleanupPreconditions, describeTarget } from '../scripts/cleanup-rate-limits.mjs'
import { createFakeSql } from './fixtures/fakeSql.mjs'

describe('cleanupRateLimits()', () => {
  it('deletes rows older than maxAgeHours and leaves newer ones alone', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T12:00:00.000Z'))
    const sql = createFakeSql()
    // Seed directly: one row 3 hours old (expired at maxAgeHours=2), one row 30 minutes old (not).
    sql._rateLimits.set('old|w', { key: 'old', window_start: '2026-01-01T09:00:00.000Z', count: 5 })
    sql._rateLimits.set('fresh|w', { key: 'fresh', window_start: '2026-01-01T11:30:00.000Z', count: 2 })

    const result = await cleanupRateLimits({ sql, maxAgeHours: 2, log: () => {} })
    expect(result).toEqual({ deleted: 1, batches: 1, truncated: false })
    expect(sql._rateLimits.has('old|w')).toBe(false)
    expect(sql._rateLimits.has('fresh|w')).toBe(true)
    vi.useRealTimers()
  })

  it('works in bounded batches rather than one unbounded DELETE (never deletes more than batchSize per statement)', async () => {
    const sql = createFakeSql()
    const longAgo = '2020-01-01T00:00:00.000Z'
    for (let i = 0; i < 25; i++) sql._rateLimits.set(`k${i}|w`, { key: `k${i}`, window_start: longAgo, count: 1 })

    const result = await cleanupRateLimits({ sql, maxAgeHours: 1, batchSize: 10, log: () => {} })
    expect(result).toEqual({ deleted: 25, batches: 3, truncated: false }) // 10 + 10 + 5
    expect(sql._rateLimits.size).toBe(0)
    const deleteCalls = sql._calls.filter((c) => c.includes('DELETE FROM publisher_rate_limits'))
    expect(deleteCalls.length).toBe(3)
  })

  it('an asynchronous failure (the query rejects) propagates clearly instead of reporting a false success', async () => {
    const sql = createFakeSql()
    sql._rateLimits.set('k|w', { key: 'k', window_start: '2020-01-01T00:00:00.000Z', count: 1 })
    const failingSql = { query: async () => { throw new Error('connection reset') } }
    await expect(cleanupRateLimits({ sql: failingSql, log: () => {} })).rejects.toThrow(/connection reset/)
  })

  it('a synchronous failure (sql.query throws directly, not via a rejected promise) also propagates clearly', async () => {
    const throwingSql = {
      query: () => {
        throw new Error('malformed query')
      },
    }
    await expect(cleanupRateLimits({ sql: throwingSql, log: () => {} })).rejects.toThrow(/malformed query/)
  })

  it('logs a clear summary of what it deleted', async () => {
    const sql = createFakeSql()
    sql._rateLimits.set('k|w', { key: 'k', window_start: '2020-01-01T00:00:00.000Z', count: 1 })
    const logs = []
    await cleanupRateLimits({ sql, log: (msg) => logs.push(msg) })
    expect(logs.join('\n')).toMatch(/Deleted 1 expired publisher_rate_limits row/)
  })

  describe('M-1: bounding total work, not just each statement', () => {
    it('completes normally (truncated: false) when everything fits well under maxBatches', async () => {
      const sql = createFakeSql()
      const longAgo = '2020-01-01T00:00:00.000Z'
      for (let i = 0; i < 15; i++) sql._rateLimits.set(`k${i}|w`, { key: `k${i}`, window_start: longAgo, count: 1 })

      const result = await cleanupRateLimits({ sql, batchSize: 10, maxBatches: 100, log: () => {} })
      expect(result).toEqual({ deleted: 15, batches: 2, truncated: false })
      expect(sql._rateLimits.size).toBe(0)
    })

    it('stops safely at maxBatches, reports a truncated result with exact counts, and a second run finishes the rest', async () => {
      const sql = createFakeSql()
      const longAgo = '2020-01-01T00:00:00.000Z'
      for (let i = 0; i < 25; i++) sql._rateLimits.set(`k${i}|w`, { key: `k${i}`, window_start: longAgo, count: 1 })

      const logs = []
      const first = await cleanupRateLimits({ sql, batchSize: 10, maxBatches: 2, log: (m) => logs.push(m) })
      expect(first).toEqual({ deleted: 20, batches: 2, truncated: true }) // stopped after exactly 2 batches
      expect(sql._rateLimits.size).toBe(5) // the remaining 5 are untouched, not lost
      expect(logs.join('\n')).toMatch(/Stopped at --max-batches=2/)

      // Repeated runs are safe: the second run picks up exactly where the first left off.
      const second = await cleanupRateLimits({ sql, batchSize: 10, maxBatches: 2, log: () => {} })
      expect(second).toEqual({ deleted: 5, batches: 1, truncated: false })
      expect(sql._rateLimits.size).toBe(0)
    })
  })

  describe('H-1: checkCleanupPreconditions() — never falls back to .env, requires --yes', () => {
    it('refuses when DATABASE_URL is missing from the given environment, even if argv has --yes', () => {
      const result = checkCleanupPreconditions({ env: {}, argv: ['--yes'] })
      expect(result).toEqual({ ok: false, reason: expect.stringMatching(/DATABASE_URL must be set explicitly/) })
    })

    it('refuses when --yes is missing, even with a valid DATABASE_URL', () => {
      const result = checkCleanupPreconditions({ env: { DATABASE_URL: 'postgres://user:pass@host/db' }, argv: [] })
      expect(result).toEqual({ ok: false, reason: expect.stringMatching(/Refusing to run without --yes/) })
    })

    it('refuses when both are missing', () => {
      expect(checkCleanupPreconditions({ env: {}, argv: [] }).ok).toBe(false)
    })

    it('passes only when both an explicit DATABASE_URL and --yes are present', () => {
      const result = checkCleanupPreconditions({ env: { DATABASE_URL: 'postgres://user:pass@host/db' }, argv: ['--yes'] })
      expect(result).toEqual({ ok: true, url: 'postgres://user:pass@host/db' })
    })

    it('.env cannot silently supply the target: an env object without DATABASE_URL refuses, regardless of what this project\'s real .env file contains', () => {
      // Proves the function only ever looks at the `env` object it's explicitly given — never
      // at process.env, and never via this project's loadEnv() — by passing an env object that
      // omits DATABASE_URL while making no assumption about what the real process.env holds.
      const result = checkCleanupPreconditions({ env: { SOME_OTHER_VAR: '1' }, argv: ['--yes'] })
      expect(result.ok).toBe(false)
    })

    it('the script module itself never imports or calls loadEnv — there is no code path by which .env could be read', () => {
      // Checks actual code constructs (an import statement, a function call), not the prose in
      // this file's own doc comments explaining that there is no such call.
      const source = fs.readFileSync(path.resolve(import.meta.dirname, '../scripts/cleanup-rate-limits.mjs'), 'utf8')
      expect(source).not.toMatch(/import\s*\{[^}]*loadEnv/)
      expect(source).not.toMatch(/loadEnv\(/)
    })
  })

  describe('describeTarget() — host and database name only, never credentials', () => {
    it('extracts host and dbName, omitting the user/password entirely', () => {
      expect(describeTarget('postgres://neondb_owner:TopSecret99@ep-cool-host.aws.neon.tech/neondb')).toEqual({
        host: 'ep-cool-host.aws.neon.tech',
        dbName: 'neondb',
      })
    })
  })
})
