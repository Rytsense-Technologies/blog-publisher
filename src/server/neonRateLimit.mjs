/**
 * Fixed-window rate limiter backed by Neon (publisher_rate_limits — see src/db/schema.sql),
 * for when multiple serverless instances need to share one limit. Same `{ allow(key) }`
 * interface as the in-memory limiter (src/server/rateLimit.mjs), just async.
 *
 * Windows are epoch-aligned (floor(now / windowMs) * windowMs) rather than starting fresh from
 * each key's first hit like the in-memory version — a standard, simpler fixed-window approach
 * that is equally effective at stopping abuse and, unlike a per-key sliding start, is a single
 * atomic UPSERT with no read-then-write race.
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
      // Cheap, unsynchronized housekeeping — fine if it occasionally runs twice or not at all.
      // A failure here (sync throw or async rejection) must never affect allow()'s own result.
      if (Math.random() < 0.01) {
        try {
          sql`DELETE FROM publisher_rate_limits WHERE window_start < ${new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString()}`.catch(() => {})
        } catch {
          // ignore — best-effort cleanup only
        }
      }
      return rows[0].count <= limit
    },
  }
}
