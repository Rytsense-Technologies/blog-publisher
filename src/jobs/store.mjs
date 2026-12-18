/**
 * Publishing history / job state: one JSON file in the data directory
 * (gitignored). Writes are serialized and atomic (temp file + rename), so a
 * crash never leaves a half-written history.
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export const STAGES = [
  ['fetch', 'Document fetching'],
  ['extract', 'Content extraction'],
  ['validate', 'Content validation'],
  ['images', 'Image processing'],
  ['convert', 'Portable Text conversion'],
  ['create', 'Sanity document creation'],
  ['publish', 'Sanity publishing'],
]

// Same shape the API routes accept (/api/blog/<id>/...).
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export function emptyStages() {
  return Object.fromEntries(STAGES.map(([key, label]) => [key, { label, state: 'pending', message: '', at: null }]))
}

export function createJobStore(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true })
  const file = path.join(dataDir, 'jobs.json')
  let data = { jobs: {} }
  if (fs.existsSync(file)) {
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      fs.copyFileSync(file, `${file}.corrupt-${Date.now()}`)
    }
  }
  let writing = Promise.resolve()
  const persist = () => {
    const snapshot = JSON.stringify(data, null, 1)
    writing = writing.then(async () => {
      const tmp = `${file}.${process.pid}.tmp`
      await fs.promises.writeFile(tmp, snapshot)
      await fs.promises.rename(tmp, file)
    })
    return writing
  }

  return {
    create(fields) {
      const now = new Date().toISOString()
      const job = { id: crypto.randomUUID(), createdAt: now, updatedAt: now, status: 'importing', stages: emptyStages(), errors: [], warnings: [], ...fields }
      data.jobs[job.id] = job
      persist()
      return job
    },
    get(id) {
      return data.jobs[id] || null
    },
    // `patch.updatedAt` is normally omitted, so a fresh timestamp is stamped on every update —
    // except when a caller explicitly passes one (used to fully revert a job to a prior snapshot,
    // e.g. undoing a claim() that turned out not to lead anywhere, without even that revert
    // itself looking like a change).
    update(id, patch) {
      const job = data.jobs[id]
      if (!job) return null
      Object.assign(job, patch, patch.updatedAt === undefined ? { updatedAt: new Date().toISOString() } : {})
      persist()
      return job
    },
    stage(id, key, state, message = '') {
      const job = data.jobs[id]
      if (!job) return
      job.stages[key] = { ...job.stages[key], state, message, at: new Date().toISOString() }
      job.updatedAt = job.stages[key].at
      persist()
    },
    /**
     * Atomic compare-and-set: applies `patch` only if the job's current status is one of
     * `allowedStatuses`, returning the updated job, or null if the job is missing or its status
     * didn't match (already claimed by someone else). Single-process JSON store: this check and
     * the mutation below never interleave with another call (no `await` in between), so a plain
     * check-then-set is already atomic here. The Neon store implements the same contract with a
     * real SQL `WHERE status = ANY(...)` for cross-instance safety.
     */
    claim(id, allowedStatuses, patch) {
      const job = data.jobs[id]
      if (!job || !allowedStatuses.includes(job.status)) return null
      Object.assign(job, patch, { updatedAt: new Date().toISOString() })
      persist()
      return job
    },
    /**
     * Removes one history entry (and everything stored on it: preview, pendingUpdate,
     * stages, errors). The removal and its audit record land in the same atomic write,
     * so a crash never leaves the entry half-deleted. Other entries are not touched.
     */
    remove(id, audit = {}) {
      const job = data.jobs[id]
      if (!job) return null
      delete data.jobs[id]
      data.removedJobs = [
        ...(data.removedJobs || []),
        { id: job.id, title: job.title || job.documentTitle || null, docUrl: job.docUrl || null, slug: job.slug || null, region: job.region || null, status: job.status, createdAt: job.createdAt, removedAt: new Date().toISOString(), ...audit },
      ].slice(-500)
      persist()
      return job
    },
    /**
     * Merges history from another jobs.json (same format) — used to carry local history
     * onto a server's persistent disk. Never overwrites: an id that already exists here is
     * skipped, so importing the same file twice changes nothing. An entry deleted here (listed in
     * removedJobs) is not brought back by an older file. Only entries the API can address
     * (UUID ids, as created by create()) are accepted.
     */
    importHistory(other) {
      const result = { added: 0, skipped: 0 }
      const incoming = other && typeof other === 'object' && other.jobs && typeof other.jobs === 'object' ? Object.values(other.jobs) : null
      if (!incoming) throw new Error('Not a publisher history file (expected { "jobs": { ... } }).')
      const removedHere = new Set((data.removedJobs || []).map((r) => r.id))
      for (const job of incoming) {
        const valid = job && typeof job === 'object' && typeof job.id === 'string' && UUID.test(job.id) && typeof job.createdAt === 'string' && typeof job.status === 'string'
        if (!valid || Object.hasOwn(data.jobs, job.id) || removedHere.has(job.id)) {
          result.skipped++
          continue
        }
        data.jobs[job.id] = job
        result.added++
      }
      if (Array.isArray(other.removedJobs) && other.removedJobs.length) {
        const seen = new Set((data.removedJobs || []).map((r) => `${r.id}|${r.removedAt}`))
        const extra = other.removedJobs.filter((r) => r && r.id && !seen.has(`${r.id}|${r.removedAt}`))
        data.removedJobs = [...(data.removedJobs || []), ...extra].sort((a, b) => String(a.removedAt).localeCompare(String(b.removedAt))).slice(-500)
      }
      persist()
      return result
    },
    /** Newest first; `limit` (optional) caps how many are returned. */
    list({ limit } = {}) {
      const all = Object.values(data.jobs).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      return limit ? all.slice(0, limit) : all
    },
    /** The one history row mapped to this Sanity document id, or null — the duplicate-import check. */
    findBySanityId(sanityId) {
      return Object.values(data.jobs).find((j) => j.sanityDocumentId === sanityId) || null
    },
    /**
     * URL reservations for publishing (see pipeline.mjs runPublish): at most one job at a time
     * may write a given canonical URL (`post:<region>:<slug>`). Synchronous check-and-set — atomic
     * within this single process, which is the only way the JSON store is ever used. Same
     * contract as the Neon store's versions below.
     *  - reserve: acquired if free, already ours (re-entrant: a job's own retry), or expired.
     *  - renewReservation: extends it only while it is still ours.
     *  - releaseReservation: removes it only if it is ours.
     */
    reserve(key, owner, ttlMs) {
      const now = Date.now()
      data.reservations = data.reservations || {}
      const cur = data.reservations[key]
      if (cur && cur.owner !== owner && Date.parse(cur.expiresAt) > now) return { acquired: false, holder: cur.owner, expiresAt: cur.expiresAt }
      data.reservations[key] = { owner, acquiredAt: cur?.owner === owner ? cur.acquiredAt : new Date(now).toISOString(), expiresAt: new Date(now + ttlMs).toISOString() }
      persist()
      return { acquired: true }
    },
    renewReservation(key, owner, ttlMs) {
      const cur = data.reservations?.[key]
      if (!cur || cur.owner !== owner) return false
      cur.expiresAt = new Date(Date.now() + ttlMs).toISOString()
      persist()
      return true
    },
    releaseReservation(key, owner) {
      const cur = data.reservations?.[key]
      if (!cur || cur.owner !== owner) return false
      delete data.reservations[key]
      persist()
      return true
    },
    flush: () => writing,
  }
}
