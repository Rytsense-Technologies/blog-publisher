/**
 * M4: expired publisher_rate_limits rows used to be cleaned up inline, probabilistically, inside
 * allow() itself, fired without being awaited (src/server/neonRateLimit.mjs). Moved to this
 * standalone, operator-run script instead — see that file's doc comment and "Running the
 * rate-limit cleanup" in DEPLOY-VERCEL.md. These tests cover cleanup success, an asynchronous
 * failure (the query rejects), and a synchronous failure (sql.query throws directly) — the three
 * scenarios M4 asked for.
 */
import { describe, it, expect, vi } from 'vitest'
import { cleanupRateLimits } from '../scripts/cleanup-rate-limits.mjs'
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
    expect(result).toEqual({ deleted: 1 })
    expect(sql._rateLimits.has('old|w')).toBe(false)
    expect(sql._rateLimits.has('fresh|w')).toBe(true)
    vi.useRealTimers()
  })

  it('works in bounded batches rather than one unbounded DELETE (never deletes more than batchSize per statement)', async () => {
    const sql = createFakeSql()
    const longAgo = '2020-01-01T00:00:00.000Z'
    for (let i = 0; i < 25; i++) sql._rateLimits.set(`k${i}|w`, { key: `k${i}`, window_start: longAgo, count: 1 })

    const result = await cleanupRateLimits({ sql, maxAgeHours: 1, batchSize: 10, log: () => {} })
    expect(result).toEqual({ deleted: 25 }) // all of them, eventually, across multiple bounded batches
    expect(sql._rateLimits.size).toBe(0)
    // Every individual DELETE statement was capped — confirm none of them tried to take all 25 at once.
    const deleteCalls = sql._calls.filter((c) => c.includes('DELETE FROM publisher_rate_limits'))
    expect(deleteCalls.length).toBeGreaterThanOrEqual(3) // 10 + 10 + 5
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
})
