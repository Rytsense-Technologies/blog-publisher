/**
 * Neon-backed job store: same behavioral contract as the JSON file store (see
 * deployment.test.mjs's "history migration" describe block for the JSON-store version of these
 * same guarantees), but driven through a hand-rolled fake `sql` tagged-template function instead
 * of a real Neon connection. The fake executes each query eagerly against an in-memory table
 * (dispatched by recognizing the fixed query shapes createNeonJobStore() actually issues) and
 * trusts Postgres itself for real transactional atomicity — this only exercises our own query
 * construction and result handling.
 */
import { describe, it, expect } from 'vitest'
import { createNeonJobStore } from '../src/jobs/neonStore.mjs'
import { createFakeSql } from './fixtures/fakeSql.mjs'

const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const job = (id, createdAt = '2026-11-20T10:00:00.000Z', extra = {}) => ({ id, createdAt, updatedAt: createdAt, status: 'sanity_published', title: id, ...extra })

describe('Neon job store — same contract as the JSON file store', () => {
  it('create/get/update/stage round-trip through the fake connection', async () => {
    const sql = createFakeSql()
    const store = createNeonJobStore(sql)
    const created = await store.create({ title: 'Hello' })
    expect(created.status).toBe('importing')
    expect(await store.get(created.id)).toEqual(created)

    const updated = await store.update(created.id, { status: 'ready' })
    expect(updated.status).toBe('ready')
    expect((await store.get(created.id)).status).toBe('ready')

    await store.stage(created.id, 'fetch', 'done', 'ok')
    expect((await store.get(created.id)).stages.fetch).toMatchObject({ state: 'done', message: 'ok' })

    expect(await store.get('does-not-exist')).toBeNull()
  })

  it('list() sorts newest first', async () => {
    const sql = createFakeSql()
    const store = createNeonJobStore(sql)
    const a = await store.create({ title: 'first' })
    await new Promise((r) => setTimeout(r, 2))
    const b = await store.create({ title: 'second' })
    const listed = await store.list()
    expect(listed.map((j) => j.id)).toEqual([b.id, a.id])
    expect((await store.list({ limit: 1 })).map((j) => j.id)).toEqual([b.id])
  })

  it('claim() is a compare-and-set: only the matching allowed status can transition, a second attempt is refused', async () => {
    const sql = createFakeSql()
    const store = createNeonJobStore(sql)
    const created = await store.create({ title: 'x' })
    await store.update(created.id, { status: 'ready' })

    const claimed = await store.claim(created.id, ['ready', 'failed'], { status: 'publishing' })
    expect(claimed.status).toBe('publishing')

    // Now that status is 'publishing', a claim against the old allowed list is refused.
    expect(await store.claim(created.id, ['ready', 'failed'], { status: 'publishing' })).toBeNull()
    expect(await store.claim('missing-id', ['ready'], { status: 'publishing' })).toBeNull()
  })

  it('remove(): deletes the job, records one removed-history row, atomically', async () => {
    const sql = createFakeSql()
    const store = createNeonJobStore(sql)
    const created = await store.create({ title: 'to remove', slug: 'x', region: 'us' })
    const removedJob = await store.remove(created.id, { removedBy: 'ram' })
    expect(removedJob.id).toBe(created.id)
    expect(await store.get(created.id)).toBeNull()
    expect(sql._removed).toHaveLength(1)
    expect(sql._removed[0].payload).toMatchObject({ id: created.id, slug: 'x', region: 'us', removedBy: 'ram' })
  })

  it('remove(): keeps only the most recent 500 removed-history rows', async () => {
    const sql = createFakeSql()
    const store = createNeonJobStore(sql)
    for (let i = 0; i < 503; i++) {
      const created = await store.create({ title: `job-${i}` })
      await store.remove(created.id, {})
    }
    expect(sql._removed).toHaveLength(500)
  })

  describe('importHistory()', () => {
    it('adds valid UUID-addressable jobs, skips everything else, and is idempotent', async () => {
      const sql = createFakeSql()
      const store = createNeonJobStore(sql)
      const mine = await store.create({ title: 'already here' })
      const file = {
        jobs: {
          [U(1)]: job(U(1)),
          [U(2)]: job(U(2)),
          [mine.id]: { ...job(mine.id), title: 'IMPORTED COPY' },
          notAUuid: job('not-a-uuid'),
        },
        removedJobs: [{ id: U(9), removedAt: '2026-11-19T00:00:00.000Z' }],
      }
      expect(await store.importHistory(file)).toEqual({ added: 2, skipped: 2 })
      expect((await store.get(mine.id)).title).toBe('already here')
      // Running it again changes nothing further — every id is already present.
      expect(await store.importHistory(file)).toEqual({ added: 0, skipped: 4 })
      expect(sql._removed.some((r) => r.id === U(9))).toBe(true)
    })

    it('never resurrects a job already recorded as removed', async () => {
      const sql = createFakeSql()
      const store = createNeonJobStore(sql)
      const created = await store.create({ title: 'deleted on the server' })
      await store.remove(created.id, { removedBy: 'ram' })

      const result = await store.importHistory({ jobs: { [created.id]: job(created.id) } })
      expect(result).toEqual({ added: 0, skipped: 1 })
      expect(await store.get(created.id)).toBeNull()
    })

    it('rejects a file that is not a publisher history export', async () => {
      const sql = createFakeSql()
      const store = createNeonJobStore(sql)
      await expect(store.importHistory({ nope: 1 })).rejects.toThrow(/history file/)
    })
  })

  it('flush() resolves immediately (every write is already durable)', async () => {
    const store = createNeonJobStore(createFakeSql())
    await expect(store.flush()).resolves.toBeUndefined()
  })

  describe('ping() (M1: /healthz\'s Neon connectivity check)', () => {
    it('resolves when SELECT 1 succeeds', async () => {
      const store = createNeonJobStore(createFakeSql())
      await expect(store.ping()).resolves.toBeUndefined()
    })

    it('rejects when the query itself fails', async () => {
      const sql = createFakeSql()
      sql._failWhen(() => true) // every query fails, including SELECT 1
      const store = createNeonJobStore(sql)
      await expect(store.ping()).rejects.toThrow()
    })

    it('rejects on its own bounded timeout instead of hanging forever when the database never responds', async () => {
      const hangingSql = () => new Promise(() => {}) // never resolves or rejects on its own
      const store = createNeonJobStore(hangingSql)
      await expect(store.ping(50)).rejects.toThrow(/timed out/)
    })
  })
})
