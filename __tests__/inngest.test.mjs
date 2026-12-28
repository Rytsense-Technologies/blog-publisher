/**
 * The durable Inngest functions (src/inngest/functions.mjs) reuse the exact same pipeline logic
 * already covered by pipeline.test.mjs — these tests focus on what Inngest adds: running that
 * logic through the handler signature Inngest actually calls (`{ event, step }`), job-missing
 * handling, and the cross-instance claim-based duplicate-execution protection that backs up
 * Inngest's own `singleton` config.
 */
import { describe, it, expect } from 'vitest'
import { setup } from './fixtures/mocks.mjs'
import { sampleBlogDoc } from './fixtures/docs.mjs'
import { createImportHandler, createPublishHandler, createFailureHandler } from '../src/inngest/functions.mjs'

const DOC_URL = 'https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit'
const fakeStep = { run: (name, fn) => fn() }

describe('Inngest import/analyze handler', () => {
  it('analyzes a freshly created job and leaves it ready, just like importDoc', async () => {
    const t = setup({ docJson: sampleBlogDoc() })
    const job = await t.pipeline.createImportJob(DOC_URL, 'ram')
    expect(job.status).toBe('importing')

    const handler = createImportHandler({ pipeline: t.pipeline, store: t.store, logger: console })
    await handler({ event: { data: { jobId: job.id } }, step: fakeStep })

    const after = t.store.get(job.id)
    expect(after.status).toBe('ready')
    expect(after.preview).toBeTruthy()
  })

  it('records a fetch failure as a retryable failed job, same as importDoc', async () => {
    const t = setup({ docJson: sampleBlogDoc() })
    t.docs.getDocument = async () => {
      throw Object.assign(new Error('Share the Google Doc with bot@x'), { code: 'DOC_NOT_ACCESSIBLE' })
    }
    const job = await t.pipeline.createImportJob(DOC_URL, 'ram')
    const handler = createImportHandler({ pipeline: t.pipeline, store: t.store, logger: console })
    await handler({ event: { data: { jobId: job.id } }, step: fakeStep })

    const after = t.store.get(job.id)
    expect(after.status).toBe('failed')
    expect(after.stages.fetch.state).toBe('failed')
  })

  it('skips cleanly when the job no longer exists (e.g. deleted before the event ran)', async () => {
    const t = setup({ docJson: sampleBlogDoc() })
    const handler = createImportHandler({ pipeline: t.pipeline, store: t.store, logger: { warn() {}, info() {}, error() {} } })
    const result = await handler({ event: { data: { jobId: 'does-not-exist' } }, step: fakeStep })
    expect(result).toMatchObject({ skipped: true, reason: 'NOT_FOUND' })
  })
})

describe('Inngest publish handler', () => {
  async function readyJob(t) {
    const job = await t.pipeline.createImportJob(DOC_URL, 'ram')
    const importHandler = createImportHandler({ pipeline: t.pipeline, store: t.store, logger: console })
    await importHandler({ event: { data: { jobId: job.id } }, step: fakeStep })
    const ready = t.store.get(job.id)
    expect(ready.status).toBe('ready')
    return ready
  }

  it('publishes a ready job through to sanity_published', async () => {
    const t = setup({ docJson: sampleBlogDoc() })
    const ready = await readyJob(t)
    const publishHandler = createPublishHandler({ pipeline: t.pipeline, store: t.store, logger: console })
    await publishHandler({ event: { data: { jobId: ready.id, user: 'ram' } }, step: fakeStep })

    const after = t.store.get(ready.id)
    expect(after.status).toBe('sanity_published')
    expect(t.sanity.calls.create).toBe(1)
  })

  it('a second (retried/duplicate) event for an already-published job is skipped, never creating a second post', async () => {
    const t = setup({ docJson: sampleBlogDoc() })
    const ready = await readyJob(t)
    const publishHandler = createPublishHandler({ pipeline: t.pipeline, store: t.store, logger: console })
    await publishHandler({ event: { data: { jobId: ready.id, user: 'ram' } }, step: fakeStep })

    const result = await publishHandler({ event: { data: { jobId: ready.id, user: 'ram' } }, step: fakeStep })
    expect(result).toMatchObject({ skipped: true, reason: 'ALREADY_PUBLISHED' })
    expect(t.sanity.calls.create).toBe(1)
  })

  it('two concurrent publish events for the same job: only one actually publishes, the other is refused', async () => {
    const t = setup({ docJson: sampleBlogDoc() })
    const ready = await readyJob(t)
    const publishHandler = createPublishHandler({ pipeline: t.pipeline, store: t.store, logger: console })

    const [r1, r2] = await Promise.all([
      publishHandler({ event: { data: { jobId: ready.id, user: 'ram' } }, step: fakeStep }),
      publishHandler({ event: { data: { jobId: ready.id, user: 'priya' } }, step: fakeStep }),
    ])
    const results = [r1, r2]
    // Exactly one of the two actually ran the publish; the other backed off (the exact reason —
    // BUSY from the claim, or BAD_STATE/ALREADY_PUBLISHED from checkPublishable — depends on
    // how the two interleave, which is irrelevant: the invariant is no duplicate post).
    expect(results.filter((r) => r.skipped)).toHaveLength(1)
    expect(results.filter((r) => !r.skipped)).toHaveLength(1)
    expect(t.sanity.docs).toHaveLength(1)

    const after = t.store.get(ready.id)
    expect(after.status).toBe('sanity_published')
  })

  it('a crash mid-publish leaves the job retryable, and a later retry succeeds without a duplicate post', async () => {
    const t = setup({ docJson: sampleBlogDoc() })
    const ready = await readyJob(t)
    t.sanity.failCreate = Object.assign(new Error('Sanity create refused'), { code: 'SANITY_ERROR', recoverable: true })
    const publishHandler = createPublishHandler({ pipeline: t.pipeline, store: t.store, logger: console })
    await publishHandler({ event: { data: { jobId: ready.id, user: 'ram' } }, step: fakeStep })

    let after = t.store.get(ready.id)
    expect(after.status).toBe('failed')
    expect(t.sanity.docs).toHaveLength(0) // the attempt failed before any document landed

    t.sanity.failCreate = null
    await publishHandler({ event: { data: { jobId: ready.id, user: 'ram' } }, step: fakeStep })
    after = t.store.get(ready.id)
    expect(after.status).toBe('sanity_published')
    expect(t.sanity.docs).toHaveLength(1) // exactly one document, from the retry
  })

  it('skips cleanly when the job no longer exists', async () => {
    const t = setup({ docJson: sampleBlogDoc() })
    const publishHandler = createPublishHandler({ pipeline: t.pipeline, store: t.store, logger: { warn() {}, info() {}, error() {} } })
    const result = await publishHandler({ event: { data: { jobId: 'does-not-exist', user: 'ram' } }, step: fakeStep })
    expect(result).toMatchObject({ skipped: true, reason: 'NOT_FOUND' })
  })

  describe('C1 regression: a transient failure during stage reset must not leave the job stuck in "publishing"', () => {
    it('a failure during resetStagesForPublish (before runPublish even starts) still transitions the job to failed', async () => {
      const t = setup({ docJson: sampleBlogDoc() })
      const ready = await readyJob(t)
      t.store.stage = () => {
        throw Object.assign(new Error('ECONNRESET talking to Neon (transient)'), { code: 'ETRANSIENT' })
      }
      const logs = []
      const logger = { info() {}, warn() {}, error: (msg, meta) => logs.push({ msg, meta }) }
      const publishHandler = createPublishHandler({ pipeline: t.pipeline, store: t.store, logger })
      await publishHandler({ event: { data: { jobId: ready.id, user: 'ram' } }, step: fakeStep })

      const after = t.store.get(ready.id)
      expect(after.status).toBe('failed') // not stuck in "publishing"
      expect(after.lastError).toMatchObject({ code: 'ETRANSIENT', recoverable: true })
      expect(after.lastError.message).toMatch(/ECONNRESET/)
      expect(t.sanity.calls.create).toBe(0) // never got far enough to touch Sanity
      expect(logs.some((l) => l.msg === 'publish crashed')).toBe(true)
    })

    it('a stage-reset failure never leaks credential-shaped text into the stored error, even if the thrown message had some', async () => {
      const t = setup({ docJson: sampleBlogDoc() })
      const ready = await readyJob(t)
      t.store.stage = () => {
        throw new Error('connection failed: postgres://neondb_owner:SuperSecret123@ep-some-host.neon.tech/neondb')
      }
      const publishHandler = createPublishHandler({ pipeline: t.pipeline, store: t.store, logger: console })
      await publishHandler({ event: { data: { jobId: ready.id, user: 'ram' } }, step: fakeStep })

      const after = t.store.get(ready.id)
      expect(after.status).toBe('failed')
      expect(after.lastError.message).not.toContain('SuperSecret123')
      expect(after.lastError.message).not.toContain('neondb_owner')
      expect(after.lastError.message).toContain('[redacted]')
    })

    it('retrying (a fresh event) after a recovered stage-reset failure succeeds without a duplicate post', async () => {
      const t = setup({ docJson: sampleBlogDoc() })
      const ready = await readyJob(t)
      const originalStage = t.store.stage
      t.store.stage = () => {
        throw new Error('transient failure')
      }
      const publishHandler = createPublishHandler({ pipeline: t.pipeline, store: t.store, logger: console })
      await publishHandler({ event: { data: { jobId: ready.id, user: 'ram' } }, step: fakeStep })
      expect(t.store.get(ready.id).status).toBe('failed')
      expect(t.sanity.docs).toHaveLength(0)

      t.store.stage = originalStage // the transient condition has cleared
      await publishHandler({ event: { data: { jobId: ready.id, user: 'ram' } }, step: fakeStep })
      expect(t.store.get(ready.id).status).toBe('sanity_published')
      expect(t.sanity.docs).toHaveLength(1) // exactly one document, from the retry
    })

    it('if the recovery write itself also fails, the handler throws instead of reporting success, and says so in the logs', async () => {
      const t = setup({ docJson: sampleBlogDoc() })
      const ready = await readyJob(t)
      t.store.stage = () => {
        throw new Error('stage reset failed')
      }
      t.store.update = () => {
        throw new Error('recovery write failed too — Neon still unreachable')
      }
      const logs = []
      const logger = { info() {}, warn() {}, error: (msg, meta) => logs.push({ msg, meta }) }
      const publishHandler = createPublishHandler({ pipeline: t.pipeline, store: t.store, logger })

      await expect(publishHandler({ event: { data: { jobId: ready.id, user: 'ram' } }, step: fakeStep })).rejects.toThrow(/recovery write failed/)

      // Never silently reported success: the thrown error above is the proof, and the log says
      // exactly what happened (and stays redacted even though nothing secret was in this message).
      expect(logs.some((l) => l.msg.includes('recovery update failed'))).toBe(true)
      expect(t.sanity.calls.create).toBe(0)
    })
  })

  describe('a run that dies without recording an outcome never leaves the job stuck', () => {
    const quiet = { info() {}, warn() {}, error() {} }

    it('a retry of the same run (attempt > 0) that finds the job still "publishing" marks it failed and retryable', async () => {
      const t = setup({ docJson: sampleBlogDoc() })
      const ready = await readyJob(t)
      await t.store.claim(ready.id, [ready.status], { status: 'publishing', lastError: null }) // left by a killed attempt
      const publishHandler = createPublishHandler({ pipeline: t.pipeline, store: t.store, logger: quiet })
      const result = await publishHandler({ event: { data: { jobId: ready.id, user: 'ram' } }, step: fakeStep, attempt: 1 })
      expect(result).toMatchObject({ skipped: true, reason: 'INTERRUPTED' })
      const after = t.store.get(ready.id)
      expect(after.status).toBe('failed')
      expect(after.lastError).toMatchObject({ code: 'INTERRUPTED', recoverable: true })
      expect(t.sanity.calls.create).toBe(0)
    })

    it('onFailure (all retries used up) marks a job still in its busy status failed, and leaves any other job alone', async () => {
      const t = setup({ docJson: sampleBlogDoc() })
      const job = await t.pipeline.createImportJob(DOC_URL, 'ram')
      expect(job.status).toBe('importing')
      const onFailure = createFailureHandler({ store: t.store, logger: quiet }, { busyStatus: 'importing', stage: 'import' })
      await onFailure({ event: { data: { event: { data: { jobId: job.id } } } }, error: new Error('Neon unreachable') })
      expect(t.store.get(job.id).status).toBe('failed')
      expect(t.store.get(job.id).lastError).toMatchObject({ code: 'CRASH', recoverable: true, stage: 'import' })

      const ready = await readyJob(t)
      const onPublishFailure = createFailureHandler({ store: t.store, logger: quiet }, { busyStatus: 'publishing', stage: 'unknown' })
      await onPublishFailure({ event: { data: { event: { data: { jobId: ready.id } } } }, error: new Error('x') })
      expect(t.store.get(ready.id).status).toBe('ready') // not busy: untouched
    })

    it('the import handler throws (so Inngest retries) when its own recovery write fails', async () => {
      const t = setup({ docJson: sampleBlogDoc() })
      t.docs.getDocument = async () => {
        throw new Error('fetch failed')
      }
      const job = await t.pipeline.createImportJob(DOC_URL, 'ram')
      t.store.update = () => {
        throw new Error('recovery write failed')
      }
      const importHandler = createImportHandler({ pipeline: t.pipeline, store: t.store, logger: quiet })
      await expect(importHandler({ event: { data: { jobId: job.id } }, step: fakeStep })).rejects.toThrow(/recovery write failed/)
    })
  })

  it('refuses an invalid job the same way checkPublishable() does for the local publish()', async () => {
    const t = setup({ docJson: sampleBlogDoc({ meta: { Author: 'Nobody' } }) })
    const job = await t.pipeline.createImportJob(DOC_URL, 'ram')
    const importHandler = createImportHandler({ pipeline: t.pipeline, store: t.store, logger: console })
    await importHandler({ event: { data: { jobId: job.id } }, step: fakeStep })
    expect(t.store.get(job.id).status).toBe('invalid')

    const publishHandler = createPublishHandler({ pipeline: t.pipeline, store: t.store, logger: console })
    const result = await publishHandler({ event: { data: { jobId: job.id, user: 'ram' } }, step: fakeStep })
    expect(result).toMatchObject({ skipped: true, reason: 'INVALID' })
  })
})
