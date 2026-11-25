/**
 * H2 regression: src/server/neonRateLimit.mjs had zero test coverage before this. Driven against
 * the fake sql (see fixtures/fakeSql.mjs), which executes the upsert's read-modify-write inside
 * one synchronous exec() call — the same atomicity the real single SQL statement
 * (INSERT ... ON CONFLICT ... DO UPDATE ... RETURNING) has. That correctly proves "concurrent"
 * calls in this suite can't race each other past the limit, but it does NOT prove genuine
 * network-level contention between two separate Neon connections is safe — only a real database
 * test could show that, and this suite doesn't have one (see the production-readiness review's
 * identical caveat for the job store's claim()).
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { createNeonRateLimiter } from '../src/server/neonRateLimit.mjs'
import { createFakeSql } from './fixtures/fakeSql.mjs'

afterEach(() => {
  vi.useRealTimers()
})

describe('createNeonRateLimiter', () => {
  it('the first request initializes the counter at 1 and is allowed', async () => {
    const sql = createFakeSql()
    const limiter = createNeonRateLimiter(sql, { limit: 3, windowMs: 60000 })
    expect(await limiter.allow('login:1.2.3.4')).toBe(true)
    expect(sql._rateLimits.size).toBe(1)
    expect([...sql._rateLimits.values()][0]).toMatchObject({ key: 'login:1.2.3.4', count: 1 })
  })

  it('subsequent requests in the same window increment the counter', async () => {
    const sql = createFakeSql()
    const limiter = createNeonRateLimiter(sql, { limit: 10, windowMs: 60000 })
    await limiter.allow('k')
    await limiter.allow('k')
    await limiter.allow('k')
    expect([...sql._rateLimits.values()][0].count).toBe(3)
  })

  it('requests up to and including the limit are allowed; the one that pushes over is rejected', async () => {
    const sql = createFakeSql()
    const limiter = createNeonRateLimiter(sql, { limit: 3, windowMs: 60000 })
    expect(await limiter.allow('k')).toBe(true) // count 1
    expect(await limiter.allow('k')).toBe(true) // count 2
    expect(await limiter.allow('k')).toBe(true) // count 3 — at the limit, still allowed
    expect(await limiter.allow('k')).toBe(false) // count 4 — over the limit
    expect(await limiter.allow('k')).toBe(false) // count 5 — stays rejected
  })

  it('different keys are tracked independently', async () => {
    const sql = createFakeSql()
    const limiter = createNeonRateLimiter(sql, { limit: 1, windowMs: 60000 })
    expect(await limiter.allow('a')).toBe(true)
    expect(await limiter.allow('a')).toBe(false)
    expect(await limiter.allow('b')).toBe(true) // unaffected by "a" being over its limit
  })

  it('an expired window resets the counter instead of continuing to accumulate', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))
    const sql = createFakeSql()
    const limiter = createNeonRateLimiter(sql, { limit: 2, windowMs: 60000 })
    expect(await limiter.allow('k')).toBe(true) // window 1, count 1
    expect(await limiter.allow('k')).toBe(true) // window 1, count 2 — at the limit
    expect(await limiter.allow('k')).toBe(false) // window 1, count 3 — rejected

    vi.setSystemTime(new Date('2026-01-01T00:01:00.001Z')) // just past the 60s window boundary
    expect(await limiter.allow('k')).toBe(true) // window 2: fresh counter, allowed again
    expect(sql._rateLimits.size).toBe(2) // two distinct (key, window) rows for "k" now exist
  })

  it('concurrent calls for the same key+window cannot push the allowed count past the limit', async () => {
    const sql = createFakeSql()
    const limiter = createNeonRateLimiter(sql, { limit: 3, windowMs: 60000 })
    const results = await Promise.all(Array.from({ length: 10 }, () => limiter.allow('k')))
    expect(results.filter(Boolean)).toHaveLength(3)
    expect(results.filter((r) => !r)).toHaveLength(7)
    expect([...sql._rateLimits.values()][0].count).toBe(10) // every attempt still counted
  })

  it('the exact query shape is an atomic upsert with ON CONFLICT and RETURNING count', async () => {
    const sql = createFakeSql()
    const limiter = createNeonRateLimiter(sql, { limit: 3, windowMs: 60000 })
    await limiter.allow('k')
    const q = sql._calls.find((c) => c.includes('publisher_rate_limits') && c.includes('INSERT'))
    expect(q).toBeTruthy()
    expect(q).toMatch(/ON CONFLICT \(key, window_start\)/)
    expect(q).toMatch(/DO UPDATE SET count = publisher_rate_limits\.count \+ 1/)
    expect(q).toMatch(/RETURNING count/)
  })

  describe('fails safe on a database error (never silently allows an unlimited request)', () => {
    it('propagates the error instead of resolving to true', async () => {
      const sql = createFakeSql()
      sql._failWhen((text) => text.includes('INSERT INTO publisher_rate_limits'))
      const limiter = createNeonRateLimiter(sql, { limit: 3, windowMs: 60000 })
      await expect(limiter.allow('k')).rejects.toThrow(/simulated database failure/)
      // src/server/app.mjs's limit() helper (await limits[bucket].allow(...)) has no catch
      // around this call, so the thrown error surfaces as a request failure — the request is
      // refused, not silently let through.
    })

    it('a failure in the unawaited housekeeping delete does not affect the result', async () => {
      const sql = createFakeSql()
      sql._failWhen((text) => text.includes('DELETE FROM publisher_rate_limits'))
      const limiter = createNeonRateLimiter(sql, { limit: 3, windowMs: 60000 })
      const originalRandom = Math.random
      Math.random = () => 0 // force the probabilistic cleanup branch to run every call
      try {
        await expect(limiter.allow('k')).resolves.toBe(true)
      } finally {
        Math.random = originalRandom
      }
    })
  })
})
