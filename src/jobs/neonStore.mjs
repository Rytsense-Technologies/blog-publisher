/**
 * Publishing history / job state, backed by Neon Postgres (publisher_jobs,
 * publisher_removed_jobs — see src/db/schema.sql). Same interface as createJobStore()
 * (src/jobs/store.mjs), but every method returns a Promise: this is the production store on
 * Vercel, where there is no durable local disk and every invocation can be a different instance.
 *
 * The full job object is kept as JSONB in `payload` (identical shape to the JSON file store),
 * with id/status/created_at/updated_at duplicated as real columns for sorting and the atomic
 * `claim()` compare-and-set. update()/stage() are read-modify-write (not atomic across
 * instances) — safe because every call site that needs cross-instance safety (publish,
 * reupdate, delete) goes through claim() first; plain progress updates only ever happen from the
 * one worker that already holds the claim.
 */
import crypto from 'node:crypto'
import { STAGES, emptyStages, UUID } from './store.mjs'

export { STAGES, emptyStages }

export function createNeonJobStore(sql) {
  return {
    /**
     * Lightweight connectivity check for /healthz (src/server/app.mjs) — not part of the
     * baseline store interface the JSON file store also implements, since that store has
     * nothing equivalent to "ping" (its own health check is a plain filesystem check instead).
     * Reuses this store's own `sql` client — no second connection is created. Bounded by
     * `timeoutMs` so a health request can never hang on a slow/unreachable database; the error
     * itself is left for the caller to decide how much (if anything) to surface.
     */
    async ping(timeoutMs = 3000) {
      let timer
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Neon ping timed out')), timeoutMs)
        timer.unref?.()
      })
      try {
        await Promise.race([sql`SELECT 1`, timeout])
      } finally {
        clearTimeout(timer)
      }
    },
    async create(fields) {
      const now = new Date().toISOString()
      const job = { id: crypto.randomUUID(), createdAt: now, updatedAt: now, status: 'importing', stages: emptyStages(), errors: [], warnings: [], ...fields }
      await sql`INSERT INTO publisher_jobs (id, status, created_at, updated_at, payload) VALUES (${job.id}, ${job.status}, ${job.createdAt}, ${job.updatedAt}, ${JSON.stringify(job)}::jsonb)`
      return job
    },
    async get(id) {
      const rows = await sql`SELECT payload FROM publisher_jobs WHERE id = ${id}`
      return rows[0] ? rows[0].payload : null
    },
    // `patch.updatedAt` is normally omitted (fresh timestamp stamped below), except when a
    // caller explicitly passes one to fully revert a job to a prior snapshot — see store.mjs.
    async update(id, patch) {
      const job = await this.get(id)
      if (!job) return null
      Object.assign(job, patch, patch.updatedAt === undefined ? { updatedAt: new Date().toISOString() } : {})
      await sql`UPDATE publisher_jobs SET payload = ${JSON.stringify(job)}::jsonb, status = ${job.status}, updated_at = ${job.updatedAt} WHERE id = ${id}`
      return job
    },
    async stage(id, key, state, message = '') {
      const job = await this.get(id)
      if (!job) return
      const at = new Date().toISOString()
      job.stages[key] = { ...job.stages[key], state, message, at }
      job.updatedAt = at
      await sql`UPDATE publisher_jobs SET payload = ${JSON.stringify(job)}::jsonb, updated_at = ${at} WHERE id = ${id}`
    },
    /**
     * Atomic compare-and-set across instances: the UPDATE only takes effect if the row's status
     * (as committed in the database at the moment Postgres locks the row) is still one of
     * `allowedStatuses`. Two concurrent claims on the same job: Postgres serializes the two
     * UPDATE statements on that row, so only the first to commit can match the WHERE clause —
     * the second sees the now-changed status, affects 0 rows, and this returns null.
     */
    async claim(id, allowedStatuses, patch) {
      const job = await this.get(id)
      if (!job || !allowedStatuses.includes(job.status)) return null
      Object.assign(job, patch, { updatedAt: new Date().toISOString() })
      const rows = await sql`
        UPDATE publisher_jobs SET payload = ${JSON.stringify(job)}::jsonb, status = ${job.status}, updated_at = ${job.updatedAt}
        WHERE id = ${id} AND status = ANY(${allowedStatuses})
        RETURNING payload
      `
      return rows[0] ? rows[0].payload : null
    },
    /**
     * Removes one history entry and records its audit trail, atomically (same transaction):
     * delete from publisher_jobs, insert into publisher_removed_jobs, then trim removed history
     * to the most recent 500 rows. A crash never leaves the entry half-deleted (either both
     * halves of the transaction land, or neither does).
     */
    async remove(id, audit = {}) {
      const job = await this.get(id)
      if (!job) return null
      const removedAt = new Date().toISOString()
      const removedEntry = {
        id: job.id,
        title: job.title || job.documentTitle || null,
        docUrl: job.docUrl || null,
        slug: job.slug || null,
        region: job.region || null,
        status: job.status,
        createdAt: job.createdAt,
        removedAt,
        ...audit,
      }
      await sql.transaction([
        sql`DELETE FROM publisher_jobs WHERE id = ${id}`,
        sql`INSERT INTO publisher_removed_jobs (id, removed_at, payload) VALUES (${id}, ${removedAt}, ${JSON.stringify(removedEntry)}::jsonb)`,
        sql`DELETE FROM publisher_removed_jobs WHERE (id, removed_at) NOT IN (SELECT id, removed_at FROM publisher_removed_jobs ORDER BY removed_at DESC LIMIT 500)`,
      ])
      return job
    },
    /**
     * Merges history from a parsed jobs.json (same { jobs, removedJobs } shape the JSON file
     * store writes) — used by scripts/migrate-history.mjs. Never overwrites an existing job and
     * never resurrects one already in publisher_removed_jobs. Only UUID-addressable entries are
     * accepted. Safe to call with the same file twice: already-present ids are just skipped.
     */
    async importHistory(other) {
      const incoming = other && typeof other === 'object' && other.jobs && typeof other.jobs === 'object' ? Object.values(other.jobs) : null
      if (!incoming) throw new Error('Not a publisher history file (expected { "jobs": { ... } }).')
      const result = { added: 0, skipped: 0 }
      for (const job of incoming) {
        const valid = job && typeof job === 'object' && typeof job.id === 'string' && UUID.test(job.id) && typeof job.createdAt === 'string' && typeof job.status === 'string'
        if (!valid) {
          result.skipped++
          continue
        }
        const [hasJob, hasRemoved] = await Promise.all([
          sql`SELECT 1 FROM publisher_jobs WHERE id = ${job.id}`,
          sql`SELECT 1 FROM publisher_removed_jobs WHERE id = ${job.id} LIMIT 1`,
        ])
        if (hasJob.length || hasRemoved.length) {
          result.skipped++
          continue
        }
        await sql`INSERT INTO publisher_jobs (id, status, created_at, updated_at, payload) VALUES (${job.id}, ${job.status}, ${job.createdAt}, ${job.updatedAt || job.createdAt}, ${JSON.stringify(job)}::jsonb)`
        result.added++
      }
      if (Array.isArray(other.removedJobs) && other.removedJobs.length) {
        for (const r of other.removedJobs) {
          if (!r || typeof r !== 'object' || !r.id || !r.removedAt) continue
          const existing = await sql`SELECT 1 FROM publisher_removed_jobs WHERE id = ${r.id} AND removed_at = ${r.removedAt}`
          if (existing.length) continue
          await sql`INSERT INTO publisher_removed_jobs (id, removed_at, payload) VALUES (${r.id}, ${r.removedAt}, ${JSON.stringify(r)}::jsonb)`
        }
        await sql`DELETE FROM publisher_removed_jobs WHERE (id, removed_at) NOT IN (SELECT id, removed_at FROM publisher_removed_jobs ORDER BY removed_at DESC LIMIT 500)`
      }
      return result
    },
    /** Newest first; `limit` (optional) caps how many rows are read — the history page needs 200, not all. */
    async list({ limit } = {}) {
      const rows = limit
        ? await sql`SELECT payload FROM publisher_jobs ORDER BY created_at DESC LIMIT ${limit}`
        : await sql`SELECT payload FROM publisher_jobs ORDER BY created_at DESC`
      return rows.map((r) => r.payload)
    },
    /** The one history row mapped to this Sanity document id, or null — the duplicate-import check. */
    async findBySanityId(sanityId) {
      const rows = await sql`SELECT payload FROM publisher_jobs WHERE payload->>'sanityDocumentId' = ${sanityId} LIMIT 1`
      return rows[0] ? rows[0].payload : null
    },
    // Every write above is already durable (HTTP round trip to Neon committed before it resolves).
    /**
     * URL reservations (publisher_reservations, src/db/schema.sql) — same contract as the JSON
     * store. reserve() is ONE statement: Postgres serializes concurrent upserts on the same
     * primary key, and the conditional DO UPDATE only fires when the row is ours or expired, so
     * two instances can never both get `acquired: true`. Expiry uses the database clock (NOW()),
     * never an instance's own clock.
     */
    async reserve(key, owner, ttlMs) {
      const secs = ttlMs / 1000
      const rows = await sql`
        INSERT INTO publisher_reservations (key, owner, acquired_at, expires_at)
        VALUES (${key}, ${owner}, NOW(), NOW() + make_interval(secs => ${secs}))
        ON CONFLICT (key) DO UPDATE SET
          owner = EXCLUDED.owner,
          acquired_at = CASE WHEN publisher_reservations.owner = EXCLUDED.owner THEN publisher_reservations.acquired_at ELSE EXCLUDED.acquired_at END,
          expires_at = EXCLUDED.expires_at
        WHERE publisher_reservations.owner = EXCLUDED.owner OR publisher_reservations.expires_at < NOW()
        RETURNING owner
      `
      if (rows[0]?.owner === owner) return { acquired: true }
      const held = await sql`SELECT owner, expires_at FROM publisher_reservations WHERE key = ${key}`
      return { acquired: false, holder: held[0]?.owner || null, expiresAt: held[0]?.expires_at || null }
    },
    async renewReservation(key, owner, ttlMs) {
      const secs = ttlMs / 1000
      const rows = await sql`UPDATE publisher_reservations SET expires_at = NOW() + make_interval(secs => ${secs}) WHERE key = ${key} AND owner = ${owner} RETURNING owner`
      return rows.length > 0
    },
    async releaseReservation(key, owner) {
      const rows = await sql`DELETE FROM publisher_reservations WHERE key = ${key} AND owner = ${owner} RETURNING key`
      return rows.length > 0
    },
    flush: () => Promise.resolve(),
  }
}
