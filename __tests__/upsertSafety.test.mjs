/**
 * Safety rules for publishing over an existing Sanity post:
 *  H1 — a URL reservation: two jobs can never both publish (and own) the same canonical URL;
 *  H2 — a Studio draft is only ever discarded at the exact revision the user confirmed;
 *  M1 — revision checks (ifRevisionID): newer Studio edits are never overwritten;
 *  M2 — an existing post keeps its publish date unless the Doc gives one.
 * In-memory Sanity mock and JSON / fake-Neon stores only — never a real dataset or database.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { sampleBlogDoc } from './fixtures/docs.mjs'
import { setup, mockSanity } from './fixtures/mocks.mjs'
import { createFakeSql } from './fixtures/fakeSql.mjs'
import { createJobStore } from '../src/jobs/store.mjs'
import { createNeonJobStore } from '../src/jobs/neonStore.mjs'
import { reservationKey } from '../src/jobs/pipeline.mjs'

const DOC_A = 'https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit'
const DOC_B = 'https://docs.google.com/document/d/2BbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit'
const SLUG = 'ai-radiology-billing-guide'
const KEY = reservationKey('us', SLUG)
const LEGACY = 'b9ceece6-1ff6-4ba0-ba6f-7bccef7baec7'
const NEW_ID = `post-us-${SLUG}`

const studioPost = (extra = {}) => ({
  _id: LEGACY,
  _rev: 'pub-1',
  _type: 'post',
  _createdAt: '2025-06-01T00:00:00.000Z',
  region: 'us',
  slug: { _type: 'slug', current: SLUG },
  title: 'Old title from Studio',
  publishedAt: '2024-02-03T04:05:06.000Z',
  reviewer: { _type: 'reference', _ref: 'author-reviewer' },
  ...extra,
})
const studioDraft = (extra = {}) => studioPost({ _id: `drafts.${LEGACY}`, _rev: 'draft-1', title: 'Unsaved Studio edit', ...extra })

const find = (sanity, id) => sanity.docs.find((d) => d._id === id)
const copy = (x) => JSON.parse(JSON.stringify(x))

/** A promise the test resolves by hand, to hold one publish at a known point. */
function gate() {
  let open
  const p = new Promise((r) => (open = r))
  return { wait: () => p, open }
}

/** Pauses the FIRST image upload (i.e. one publish, mid-flight, holding its reservation). */
function pauseFirstUpload(sanity) {
  const entered = gate()
  const release = gate()
  const orig = sanity.uploadImage.bind(sanity)
  let first = true
  sanity.uploadImage = async (...args) => {
    if (first) {
      first = false
      entered.open()
      await release.wait()
    }
    return orig(...args)
  }
  return { entered: entered.wait, release: release.open }
}

async function importJob(t, url = DOC_A) {
  return copy(await t.pipeline.importDoc(url, 'ram'))
}

afterEach(() => vi.restoreAllMocks())

// ─────────────────────────────────────────────────────────────────────────────
describe('H1 — URL reservation: overlapping publishes', () => {
  it('two jobs updating the same existing post: the second is refused while the first holds the URL; exactly one owner', async () => {
    const sanity = mockSanity({ posts: [studioPost()] })
    const t = setup({ docJson: sampleBlogDoc(), sanity })
    const a = await importJob(t, DOC_A)
    const b = await importJob(t, DOC_B)
    expect([a.status, b.status]).toEqual(['ready', 'ready']) // nobody owns the post yet

    const pause = pauseFirstUpload(sanity)
    const runA = t.pipeline.publish(a.id, 'ram')
    await pause.entered() // A is mid-publish and holds the reservation
    await t.pipeline.publish(b.id, 'ram').done // B runs to completion while A is paused
    expect(t.store.get(b.id)).toMatchObject({ status: 'failed', lastError: { code: 'URL_BUSY', recoverable: true } })
    expect(sanity.calls.update).toBe(0)

    pause.release()
    await runA.done
    expect(t.store.get(a.id)).toMatchObject({ status: 'sanity_published', sanityDocumentId: LEGACY })

    // B's retry, now that A finished, is refused by the recorded ownership — never a second owner.
    await t.pipeline.publish(b.id, 'ram').done
    expect(t.store.get(b.id).status).toBe('failed')
    expect(t.store.get(b.id).lastError.message).toMatch(/already managed in the publishing history/)
    const owners = [t.store.get(a.id), t.store.get(b.id)].filter((j) => j.sanityDocumentId === LEGACY)
    expect(owners).toHaveLength(1)
    expect(sanity.calls.update).toBe(1)
    expect(sanity.docs.map((d) => d._id)).toEqual([LEGACY])
  })

  it('freely interleaved publishes (Promise.all) of the same existing post still end with exactly one owner', async () => {
    const sanity = mockSanity({ posts: [studioPost()] })
    const t = setup({ docJson: sampleBlogDoc(), sanity })
    const a = await importJob(t, DOC_A)
    const b = await importJob(t, DOC_B)
    const runs = [t.pipeline.publish(a.id, 'ram'), t.pipeline.publish(b.id, 'ram')]
    await Promise.all(runs.map((r) => r.done))
    const jobs = [t.store.get(a.id), t.store.get(b.id)]
    expect(jobs.filter((j) => j.sanityDocumentId === LEGACY && j.status === 'sanity_published')).toHaveLength(1)
    expect(jobs.filter((j) => j.status === 'failed')).toHaveLength(1)
    expect(sanity.calls.update).toBe(1)
  })

  it('two jobs creating the same NEW URL: one creates, the other is refused — one document, one owner', async () => {
    const sanity = mockSanity()
    const t = setup({ docJson: sampleBlogDoc(), sanity })
    const a = await importJob(t, DOC_A)
    const b = await importJob(t, DOC_B)
    const pause = pauseFirstUpload(sanity)
    const runA = t.pipeline.publish(a.id, 'ram')
    await pause.entered()
    await t.pipeline.publish(b.id, 'ram').done
    expect(t.store.get(b.id).lastError.code).toBe('URL_BUSY')
    pause.release()
    await runA.done
    expect(t.store.get(a.id)).toMatchObject({ status: 'sanity_published', sanityDocumentId: NEW_ID })
    expect(sanity.calls.create).toBe(1)
    expect(sanity.docs).toHaveLength(1)
  })

  it('releases the reservation after a failed publish, so another job can publish right away', async () => {
    const sanity = mockSanity()
    const t = setup({ docJson: sampleBlogDoc(), sanity })
    const a = await importJob(t, DOC_A)
    sanity.failUpload = Object.assign(new Error('upload timeout'), { recoverable: true })
    await t.pipeline.publish(a.id, 'ram').done
    expect(t.store.get(a.id).status).toBe('failed')
    expect(t.store.reserve(KEY, 'someone-else', 60000).acquired).toBe(true)
  })

  it('releases the reservation when the publish crashes with an unexpected exception', async () => {
    const sanity = mockSanity()
    const t = setup({ docJson: sampleBlogDoc(), sanity })
    const a = await importJob(t, DOC_A)
    const stage = t.store.stage.bind(t.store)
    t.store.stage = (id, key, state, ...rest) => {
      if (id === a.id && key === 'convert' && state === 'running') throw new Error('simulated crash')
      return stage(id, key, state, ...rest)
    }
    await t.pipeline.publish(a.id, 'ram').done
    expect(t.store.get(a.id).lastError).toMatchObject({ code: 'CRASH', recoverable: true })
    expect(t.store.reserve(KEY, 'someone-else', 60000).acquired).toBe(true)
  })

  it('a job’s own retry re-takes its leftover reservation (e.g. after a process crash); another job’s live one blocks', async () => {
    const t = setup({ docJson: sampleBlogDoc(), sanity: mockSanity() })
    const a = await importJob(t, DOC_A)
    t.store.reserve(KEY, a.id, 60000) // left behind by a crashed attempt of A
    await t.pipeline.publish(a.id, 'ram').done
    expect(t.store.get(a.id).status).toBe('sanity_published')

    const t2 = setup({ docJson: sampleBlogDoc(), sanity: mockSanity() })
    const b = await importJob(t2, DOC_B)
    t2.store.reserve(KEY, 'other-live-job', 60000)
    await t2.pipeline.publish(b.id, 'ram').done
    expect(t2.store.get(b.id).lastError.code).toBe('URL_BUSY')
  })

  it('stale reservation: an expired holder is taken over, and the old holder then stops before writing', async () => {
    const sanity = mockSanity()
    const t = setup({ docJson: sampleBlogDoc(), sanity, pipelineOptions: { reservationTtlMs: 30 } })
    const a = await importJob(t, DOC_A)
    const b = await importJob(t, DOC_B)
    const pause = pauseFirstUpload(sanity)
    const runA = t.pipeline.publish(a.id, 'ram')
    await pause.entered()
    await new Promise((r) => setTimeout(r, 80)) // A's 30 ms reservation expires while it is stuck
    await t.pipeline.publish(b.id, 'ram').done // B takes the expired reservation and publishes
    expect(t.store.get(b.id)).toMatchObject({ status: 'sanity_published', sanityDocumentId: NEW_ID })
    pause.release()
    await runA.done
    expect(t.store.get(a.id)).toMatchObject({ status: 'failed', lastError: { code: 'RESERVATION_LOST', stage: 'create' } })
    expect(t.store.get(a.id).sanityDocumentId ?? null).toBeNull()
    expect(sanity.calls.create).toBe(1)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
describe('H1 — store reservation primitives (JSON store and Neon store, same contract)', () => {
  const stores = {
    json: () => {
      const store = createJobStore(fs.mkdtempSync(path.join(os.tmpdir(), 'bp-res-')))
      return { store, advance: (ms) => { const t0 = Date.now(); vi.spyOn(Date, 'now').mockReturnValue(t0 + ms) } }
    },
    neon: () => {
      const sql = createFakeSql()
      const store = createNeonJobStore(sql)
      return { store, advance: (ms) => { const t0 = Date.now(); sql._setNow(() => t0 + ms) }, sql }
    },
  }
  for (const [name, make] of Object.entries(stores)) {
    it(`${name}: exclusive, re-entrant, renew/release only by the owner, expired takeover`, async () => {
      const { store, advance } = make()
      expect(await store.reserve('k', 'A', 1000)).toEqual({ acquired: true })
      expect(await store.reserve('k', 'B', 1000)).toMatchObject({ acquired: false, holder: 'A' })
      expect(await store.reserve('k', 'A', 1000)).toEqual({ acquired: true }) // re-entrant
      expect(await store.renewReservation('k', 'B', 1000)).toBe(false)
      expect(await store.releaseReservation('k', 'B')).toBe(false)
      expect(await store.renewReservation('k', 'A', 1000)).toBe(true)
      expect(await store.reserve('other-key', 'B', 1000)).toEqual({ acquired: true }) // independent keys
      advance(5000) // A's reservation is now expired
      expect(await store.reserve('k', 'B', 1000)).toEqual({ acquired: true })
      expect(await store.renewReservation('k', 'A', 1000)).toBe(false) // A lost it — must not write
      expect(await store.releaseReservation('k', 'A')).toBe(false) // and cannot free B's
      expect(await store.releaseReservation('k', 'B')).toBe(true)
      expect(await store.reserve('k', 'A', 1000)).toEqual({ acquired: true })
    })

    it(`${name}: many concurrent reserve() calls for one key — exactly one wins`, async () => {
      const { store } = make()
      const results = await Promise.all(Array.from({ length: 20 }, (_, i) => store.reserve('race', `job-${i}`, 60000)))
      expect(results.filter((r) => r.acquired)).toHaveLength(1)
    })
  }

  it('neon: reserve is a single conditional upsert (the atomic step) using the database clock', async () => {
    const { store, sql } = stores.neon()
    await store.reserve('k', 'A', 1000)
    const q = sql._calls.find((c) => c.includes('INSERT INTO publisher_reservations'))
    expect(q).toMatch(/ON CONFLICT \(key\) DO UPDATE/)
    expect(q).toMatch(/WHERE publisher_reservations\.owner = EXCLUDED\.owner OR publisher_reservations\.expires_at < NOW\(\)/)
    expect(q).toMatch(/RETURNING owner/)
  })

  it('schema.sql creates publisher_reservations additively (IF NOT EXISTS)', () => {
    const schema = fs.readFileSync(new URL('../src/db/schema.sql', import.meta.url), 'utf8')
    expect(schema).toMatch(/CREATE TABLE IF NOT EXISTS publisher_reservations \(\s*key TEXT PRIMARY KEY,\s*owner TEXT NOT NULL,\s*acquired_at TIMESTAMPTZ NOT NULL,\s*expires_at TIMESTAMPTZ NOT NULL\s*\);/)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
describe('H2 — Studio drafts are only discarded at the confirmed revision', () => {
  it('a draft that appears after the preview stops the publish; nothing is written until it is confirmed', async () => {
    const sanity = mockSanity({ posts: [studioPost()] })
    const t = setup({ docJson: sampleBlogDoc(), sanity })
    const job = await importJob(t)
    expect(job.preview.existingPost.hasDraft).toBe(false)
    sanity.docs.push(studioDraft({ _rev: 'draft-new' })) // someone starts editing in Studio

    await t.pipeline.publish(job.id, 'ram').done
    let j = t.store.get(job.id)
    expect(j.lastError).toMatchObject({ code: 'DRAFT_CONFIRMATION_REQUIRED', recoverable: true })
    expect(j.lastError.message).toMatch(/appeared after the preview.*permanently discard/)
    expect(find(sanity, `drafts.${LEGACY}`).title).toBe('Unsaved Studio edit')
    expect(find(sanity, LEGACY).title).toBe('Old title from Studio')
    expect(sanity.calls.update).toBe(0)
    // The preview now names the draft, so the next confirmation dialog shows it.
    expect(j.preview.existingPost).toMatchObject({ hasDraft: true, draftRev: 'draft-new' })
    expect(j.warnings[0]).toMatch(/PERMANENTLY DELETES that draft/)

    await t.pipeline.recordPublishConfirmation(job.id, 'ram', { discardDraftRev: 'draft-new' })
    await t.pipeline.publish(job.id, 'ram').done
    j = t.store.get(job.id)
    expect(j.status).toBe('sanity_published')
    expect(j.publishConfirm).toBeNull()
    expect(find(sanity, `drafts.${LEGACY}`)).toBeUndefined()
  })

  it('a draft that changes after the user confirmed it is kept, and the user is asked again', async () => {
    const sanity = mockSanity({ posts: [studioPost(), studioDraft()] })
    const t = setup({ docJson: sampleBlogDoc(), sanity })
    const job = await importJob(t)
    expect(job.preview.existingPost).toMatchObject({ hasDraft: true, draftRev: 'draft-1' })
    await t.pipeline.recordPublishConfirmation(job.id, 'ram', { discardDraftRev: 'draft-1' })
    Object.assign(find(sanity, `drafts.${LEGACY}`), { _rev: 'draft-2', title: 'Even newer Studio edit' })

    await t.pipeline.publish(job.id, 'ram').done
    expect(t.store.get(job.id).lastError).toMatchObject({ code: 'DRAFT_CONFIRMATION_REQUIRED' })
    expect(t.store.get(job.id).lastError.message).toMatch(/changed after you confirmed/)
    expect(find(sanity, `drafts.${LEGACY}`).title).toBe('Even newer Studio edit')
    expect(sanity.calls.update).toBe(0)

    await t.pipeline.recordPublishConfirmation(job.id, 'ram', { discardDraftRev: 'draft-2' })
    await t.pipeline.publish(job.id, 'ram').done
    expect(t.store.get(job.id).status).toBe('sanity_published')
  })

  it('publishing without any draft confirmation never deletes the draft', async () => {
    const sanity = mockSanity({ posts: [studioPost(), studioDraft()] })
    const t = setup({ docJson: sampleBlogDoc(), sanity })
    const job = await importJob(t)
    await t.pipeline.publish(job.id, 'ram').done
    expect(t.store.get(job.id).lastError.code).toBe('DRAFT_CONFIRMATION_REQUIRED')
    expect(find(sanity, `drafts.${LEGACY}`)).toBeDefined()
  })

  it('a draft edited between the final check and the write aborts the whole transaction (revision guard)', async () => {
    const sanity = mockSanity({ posts: [studioPost(), studioDraft()] })
    const t = setup({ docJson: sampleBlogDoc(), sanity })
    const job = await importJob(t)
    await t.pipeline.recordPublishConfirmation(job.id, 'ram', { discardDraftRev: 'draft-1' })
    sanity.beforeCommit = () => Object.assign(find(sanity, `drafts.${LEGACY}`), { _rev: 'draft-race', title: 'Typed at the last second' })
    await t.pipeline.publish(job.id, 'ram').done
    expect(t.store.get(job.id).lastError).toMatchObject({ code: 'REVISION_CHANGED', recoverable: true })
    expect(find(sanity, `drafts.${LEGACY}`).title).toBe('Typed at the last second')
    expect(find(sanity, LEGACY).title).toBe('Old title from Studio') // the published patch did not apply either
  })

  it('a draft-only post also needs the confirmation, and a draft edited at the last second aborts publishing it', async () => {
    const sanity = mockSanity({ posts: [studioDraft({ _rev: 'only-1' })] })
    const t = setup({ docJson: sampleBlogDoc(), sanity })
    const job = await importJob(t)
    await t.pipeline.publish(job.id, 'ram').done
    expect(t.store.get(job.id).lastError.code).toBe('DRAFT_CONFIRMATION_REQUIRED')
    await t.pipeline.recordPublishConfirmation(job.id, 'ram', { discardDraftRev: 'only-1' })
    sanity.beforeCommit = () => Object.assign(find(sanity, `drafts.${LEGACY}`), { _rev: 'only-2' })
    await t.pipeline.publish(job.id, 'ram').done
    expect(t.store.get(job.id).lastError.code).toBe('REVISION_CHANGED')
    expect(find(sanity, LEGACY)).toBeUndefined()
    expect(find(sanity, `drafts.${LEGACY}`)).toBeDefined()
  })

  it('an existing post that appeared after a "new post" preview is not overwritten', async () => {
    const sanity = mockSanity()
    const t = setup({ docJson: sampleBlogDoc(), sanity })
    const job = await importJob(t)
    expect(job.preview.existingPost).toBeUndefined()
    sanity.docs.push(studioPost())
    await t.pipeline.publish(job.id, 'ram').done
    expect(t.store.get(job.id).lastError.code).toBe('TARGET_CHANGED')
    expect(sanity.calls).toMatchObject({ create: 0, update: 0 })
  })

  it('a confirmation can’t be recorded while a publish is running, or for a job that can’t publish', async () => {
    const sanity = mockSanity({ posts: [studioPost()] })
    const t = setup({ docJson: sampleBlogDoc(), sanity })
    const job = await importJob(t)
    const pause = pauseFirstUpload(sanity)
    const run = t.pipeline.publish(job.id, 'ram')
    await pause.entered()
    await expect(t.pipeline.recordPublishConfirmation(job.id, 'ram', { discardDraftRev: 'x' })).rejects.toMatchObject({ code: 'BUSY' })
    pause.release()
    await run.done
    await expect(t.pipeline.recordPublishConfirmation(job.id, 'ram', { discardDraftRev: null })).rejects.toMatchObject({ code: 'ALREADY_PUBLISHED' })
    await expect(t.pipeline.recordPublishConfirmation(job.id, 'ram', { discardDraftRev: { $ne: 1 } })).rejects.toMatchObject({ status: 400 })
  })
})

// ─────────────────────────────────────────────────────────────────────────────
describe('M1 — revision protection for the published post', () => {
  it('a published post edited in Studio after the preview is not overwritten; Re-validate then publish works', async () => {
    const sanity = mockSanity({ posts: [studioPost()] })
    const t = setup({ docJson: sampleBlogDoc(), sanity })
    const job = await importJob(t)
    Object.assign(find(sanity, LEGACY), { _rev: 'pub-2', title: 'Edited and published in Studio' })
    await t.pipeline.publish(job.id, 'ram').done
    expect(t.store.get(job.id).lastError).toMatchObject({ code: 'REVISION_CHANGED', recoverable: true })
    expect(t.store.get(job.id).lastError.message).toMatch(/Re-validate/)
    expect(find(sanity, LEGACY).title).toBe('Edited and published in Studio')
    expect(sanity.calls.update).toBe(0)

    await t.pipeline.revalidate(job.id)
    expect(t.store.get(job.id).preview.existingPost.publishedRev).toBe('pub-2')
    await t.pipeline.publish(job.id, 'ram').done
    expect(t.store.get(job.id).status).toBe('sanity_published')
    expect(sanity.lastUpdate.ifRevisionID).toBe('pub-2')
  })

  it('a published edit between the final check and the write is rejected by ifRevisionID — nothing applied', async () => {
    const sanity = mockSanity({ posts: [studioPost()] })
    const t = setup({ docJson: sampleBlogDoc(), sanity })
    const job = await importJob(t)
    sanity.beforeCommit = () => Object.assign(find(sanity, LEGACY), { _rev: 'pub-race', title: 'Last-second Studio publish' })
    await t.pipeline.publish(job.id, 'ram').done
    expect(t.store.get(job.id).lastError.code).toBe('REVISION_CHANGED')
    expect(find(sanity, LEGACY).title).toBe('Last-second Studio publish')
    expect(t.store.get(job.id).sanityDocumentId ?? null).toBeNull()
  })

  it('a preview stored before revisions were recorded (no publishedRev) asks for Re-validate instead of writing', async () => {
    const sanity = mockSanity({ posts: [studioPost()] })
    const t = setup({ docJson: sampleBlogDoc(), sanity })
    const job = await importJob(t)
    const { publishedRev, draftRev, ...legacyPreviewPost } = t.store.get(job.id).preview.existingPost
    t.store.update(job.id, { preview: { ...t.store.get(job.id).preview, existingPost: legacyPreviewPost } })
    await t.pipeline.publish(job.id, 'ram').done
    expect(t.store.get(job.id).lastError.code).toBe('REVISION_CHANGED')
    expect(sanity.calls.update).toBe(0)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
describe('M2 — publish dates', () => {
  async function publishOver(posts, docMeta = {}) {
    const sanity = mockSanity({ posts })
    const t = setup({ docJson: sampleBlogDoc({ meta: docMeta }), sanity })
    const job = await importJob(t)
    const ep = job.preview.existingPost
    if (ep?.hasDraft) await t.pipeline.recordPublishConfirmation(job.id, 'ram', { discardDraftRev: ep.draftRev })
    await t.pipeline.publish(job.id, 'ram').done
    expect(t.store.get(job.id).status).toBe('sanity_published')
    return sanity
  }

  it('keeps the existing post’s publishedAt when the Doc has no Publish Date', async () => {
    const sanity = await publishOver([studioPost()])
    expect(find(sanity, LEGACY).publishedAt).toBe('2024-02-03T04:05:06.000Z')
  })

  it('an explicit Publish Date in the Doc replaces it (existing date mapping)', async () => {
    const sanity = await publishOver([studioPost()], { 'Publish Date': '2026-03-01' })
    expect(find(sanity, LEGACY).publishedAt).toBe(new Date('2026-03-01').toISOString())
  })

  it('an existing post with no publishedAt and a Doc with none gets the current time (new-post rule)', async () => {
    const before = Date.now()
    const sanity = await publishOver([studioPost({ publishedAt: undefined })])
    expect(Date.parse(find(sanity, LEGACY).publishedAt)).toBeGreaterThanOrEqual(before - 1000)
  })

  it('a draft-only post keeps the draft’s publishedAt', async () => {
    const sanity = await publishOver([studioDraft({ _rev: 'd', publishedAt: '2023-09-09T00:00:00.000Z' })])
    expect(find(sanity, LEGACY).publishedAt).toBe('2023-09-09T00:00:00.000Z')
  })

  it('a brand-new post is unchanged: publishedAt is now (or the Doc’s date)', async () => {
    const before = Date.now()
    const fresh = await publishOver([])
    expect(Date.parse(find(fresh, NEW_ID).publishedAt)).toBeGreaterThanOrEqual(before - 1000)
    const dated = await publishOver([], { 'Publish Date': '2026-01-15' })
    expect(find(dated, NEW_ID).publishedAt).toBe(new Date('2026-01-15').toISOString())
  })
})
