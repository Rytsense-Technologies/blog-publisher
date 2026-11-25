import { createRateLimiter } from './rateLimit.mjs'
import { createNeonRateLimiter } from './neonRateLimit.mjs'
import { createNeonClient } from '../db/client.mjs'
import { useNeonStore } from '../jobs/storeFactory.mjs'

/**
 * Picks the rate limiter backend the same way storeFactory.mjs picks the job store — in-memory
 * locally/Render (unchanged), Neon-backed when the Neon store is active (Vercel), so a limit is
 * actually shared across serverless instances instead of being reset per cold start.
 * Returns a factory with createRateLimiter's own signature: `(opts) => { allow(key) }`.
 */
export function createLimiterFactory(env = process.env) {
  if (!useNeonStore(env)) return createRateLimiter
  const sql = createNeonClient(env.DATABASE_URL)
  return (opts) => createNeonRateLimiter(sql, opts)
}
