/**
 * Fixed-window rate limiter backed by Neon (publisher_rate_limits — see src/db/schema.sql),
 * for when multiple serverless instances need to share one limit. Same `{ allow(key) }`
 * interface as the in-memory limiter (src/server/rateLimit.mjs), just async.
 *
 * Windows are epoch-aligned (floor(now / windowMs) * windowMs) rather than starting fresh from
 * each key's first hit like the in-memory version — a standard, simpler fixed-window approach
 * that is equally effective at stopping abuse and, unlike a per-key sliding start, is a single
 * atomic UPSERT with no read-then-write race.
 *
 * allow() does not clean up expired rows itself (it used to, via an unawaited fire-and-forget
 * DELETE — removed: on Vercel, a function instance can be frozen right after the response is
 * sent, so that work had no real guarantee of ever running, and awaiting it here would add
 * latency to every rate-limit decision for a concern that has nothing to do with the decision
 * itself). Expired-row cleanup is now scripts/cleanup-rate-limits.mjs, run independently of any
 * request — see that file and DEPLOY-VERCEL.md for how to schedule it.
 */
export function createNeonRateLimiter(sql, { limit, windowMs }) {
  return {
    async allow(key) {
      const windowStart = new Date(Math.floor(Date.now() / windowMs) * windowMs).toISOString()
      const rows = await sql`
        INSERT INTO publisher_rate_limits (key, window_start, count)
        VALUES (${key}, ${windowStart}, 1)
        ON CONFLICT (key, window_start) DO UPDATE SET count = publisher_rate_limits.count + 1
        RETURNING count
      `
      return rows[0].count <= limit
    },
  }
}
