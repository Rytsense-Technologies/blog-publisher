/** Fixed-window in-memory rate limiter: allow(key) → true while under `limit` per `windowMs`. */
export function createRateLimiter({ limit, windowMs }) {
  const hits = new Map()
  return {
    allow(key) {
      const now = Date.now()
      const entry = hits.get(key)
      if (!entry || now > entry.reset) {
        hits.set(key, { count: 1, reset: now + windowMs })
        if (hits.size > 5000) for (const [k, v] of hits) if (now > v.reset) hits.delete(k)
        return true
      }
      entry.count++
      return entry.count <= limit
    },
  }
}
