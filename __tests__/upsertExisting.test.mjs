/**
 * Import of a Google Doc whose URL (region + slug) already exists in Sanity: publishing updates
 * that exact post in place (same _id) instead of failing, and fails safely when the match is
 * ambiguous. All Sanity access is the in-memory mock — never a real dataset.
 */
import { describe, it, expect } from 'vitest'
import { sampleBlogDoc } from './fixtures/docs.mjs'
import { setup, mockSanity } from './fixtures/mocks.mjs'
import { resolveExisting } from '../src/jobs/pipeline.mjs'
import { createSanityGateway, REVISION_GUARD_FIELD } from '../src/sanity/sanityGateway.mjs'

const DOC_URL = 'https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit'
const SLUG = 'ai-radiology-billing-guide'
const URL_US = `https://rytsensetech.com/us/blog/${SLUG}/`
const LEGACY = 'b9ceece6-1ff6-4ba0-ba6f-7bccef7baec7' // a random-UUID post created in Sanity Studio
const PREDICTABLE = `post-us-${SLUG}`

const studioPost = (extra = {}) => ({
  _id: LEGACY,
  _type: 'post',
  _createdAt: '2025-06-01T00:00:00.000Z',
  region: 'us',
  slug: { _type: 'slug', current: SLUG },
  title: 'Old title from Studio',
  body: [{ _type: 'block', _key: 'old', children: [{ _type: 'span', text: 'old body' }] }],
  // Fields the importer does not manage — must survive the update untouched.
  reviewer: { _type: 'reference', _ref: 'author-reviewer' },
  relatedPosts: [{ _type: 'reference', _ref: 'post-us-other', _key: 'r1' }],
  closingCta: { title: 'Book a demo' },
  ...extra,
})

async function importAndPublish(posts, { confirmDraft = true, ...opts } = {}) {
  const sanity = mockSanity({ posts })
  const t = setup({ docJson: sampleBlogDoc(), sanity, ...opts })
  const live = await t.pipeline.importDoc(DOC_URL, 'ram')
  // Snapshot: the JSON store hands back its own live object, which publishing then mutates.
  const job = JSON.parse(JSON.stringify(live))
  // What the Publish dialog sends: the Studio draft revision the user agreed to discard.
  const ep = job.preview?.existingPost
  if (confirmDraft && ep?.hasDraft) await t.pipeline.recordPublishConfirmation(job.id, 'ram', { discardDraftRev: ep.draftRev })
  if (job.status === 'ready') await t.pipeline.publish(job.id, 'ram').done
  return { ...t, job, final: t.store.get(job.id) }
}

const postsAt = (docs, region = 'us') => docs.filter((d) => d.slug?.current === SLUG && d.region === region)

describe('publishing a Doc whose URL already exists in Sanity', () => {
  it('updates the existing published post in place, keeping its ID and unmanaged fields', async () => {
    const { final, sanity, job } = await importAndPublish([studioPost()])
    expect(job.status).toBe('ready')
    expect(final.status).toBe('sanity_published')
    expect(final.sanityDocumentId).toBe(LEGACY)
    expect(final.blogUrl).toBe(URL_US)
    expect(final.updatedExistingPost).toBe(true)
    expect(final.stages.create.message).toMatch(`Updated existing post ${LEGACY}`)

    // No second document, nothing created.
    expect(sanity.calls.create).toBe(0)
    expect(sanity.calls.update).toBe(1)
    expect(sanity.docs).toHaveLength(1)
    const doc = sanity.docs[0]
    expect(doc._id).toBe(LEGACY)
    // Imported content replaced the managed fields…
    expect(doc.title).not.toBe('Old title from Studio')
    expect(JSON.stringify(doc.body)).not.toContain('old body')
    // …identity and everything else kept.
    expect(doc.slug.current).toBe(SLUG)
    expect(doc.region).toBe('us')
    expect(doc.reviewer).toEqual({ _type: 'reference', _ref: 'author-reviewer' })
    expect(doc.relatedPosts).toEqual([{ _type: 'reference', _ref: 'post-us-other', _key: 'r1' }])
    expect(doc.closingCta).toEqual({ title: 'Book a demo' })
  })

  it('handles a published post with a pending Studio draft: updates the published copy and removes the stale draft', async () => {
    const draft = studioPost({ _id: `drafts.${LEGACY}`, title: 'Unsaved Studio edit' })
    const { final, sanity, job } = await importAndPublish([studioPost(), draft])
    expect(job.warnings[0]).toMatch(/PERMANENTLY DELETES that draft/)
    expect(final.status).toBe('sanity_published')
    expect(final.sanityDocumentId).toBe(LEGACY)
    expect(sanity.lastUpdate).toMatchObject({ id: LEGACY, ifRevisionID: job.preview.existingPost.publishedRev, discardDraftRev: job.preview.existingPost.draftRev })
    expect(sanity.docs.map((d) => d._id)).toEqual([LEGACY])
  })

  it('publishes a draft-only post under its own ID with the imported content, keeping the draft’s other fields', async () => {
    const draftOnly = studioPost({ _id: `drafts.${LEGACY}` })
    const { final, sanity } = await importAndPublish([draftOnly])
    expect(final.status).toBe('sanity_published')
    expect(final.sanityDocumentId).toBe(LEGACY)
    expect(sanity.calls.create).toBe(0)
    expect(sanity.calls.publishDraft).toBe(1)
    expect(sanity.docs.map((d) => d._id)).toEqual([LEGACY])
    expect(sanity.docs[0]).toMatchObject({ _type: 'post', region: 'us', reviewer: { _ref: 'author-reviewer' }, closingCta: { title: 'Book a demo' } })
    expect(sanity.docs[0].title).not.toBe('Old title from Studio')
  })

  it('updates a post at the predictable ID (one this tool published earlier from another job) the same way', async () => {
    const { final, sanity } = await importAndPublish([studioPost({ _id: PREDICTABLE })])
    expect(final.sanityDocumentId).toBe(PREDICTABLE)
    expect(sanity.docs).toHaveLength(1)
    expect(sanity.calls.create).toBe(0)
  })

  it('a new slug still creates a new post', async () => {
    const other = studioPost({ slug: { current: 'some-other-post' } })
    const { final, sanity } = await importAndPublish([other])
    expect(final.status).toBe('sanity_published')
    expect(final.sanityDocumentId).toBe(PREDICTABLE)
    expect(final.updatedExistingPost).toBeUndefined()
    expect(sanity.calls.create).toBe(1)
    expect(sanity.calls.update).toBe(0)
    expect(sanity.docs.find((d) => d._id === LEGACY).title).toBe('Old title from Studio')
  })

  it('the same slug in another region is a different URL: creates the US post, never touches the global one', async () => {
    const globalPost = studioPost({ _id: `post-global-${SLUG}`, region: 'global' })
    const { final, sanity } = await importAndPublish([globalPost])
    expect(final.sanityDocumentId).toBe(PREDICTABLE)
    expect(sanity.calls.create).toBe(1)
    expect(sanity.calls.update).toBe(0)
    expect(postsAt(sanity.docs, 'global')).toEqual([{ ...globalPost, _rev: expect.any(String) }])
    expect(postsAt(sanity.docs, 'global')[0].title).toBe('Old title from Studio')
    expect(postsAt(sanity.docs, 'us')).toHaveLength(1)
  })

  it('fails safely when two different posts match the URL, naming both IDs', async () => {
    const { job, sanity } = await importAndPublish([studioPost(), studioPost({ _id: PREDICTABLE })])
    expect(job.status).toBe('invalid')
    expect(job.errors[0]).toMatch(/More than one Sanity post matches/)
    expect(job.errors[0]).toContain(LEGACY)
    expect(job.errors[0]).toContain(PREDICTABLE)
    expect(sanity.calls).toMatchObject({ create: 0, update: 0, publishDraft: 0 })
  })

  it('fails safely when a document sits at this post’s ID with a different slug', async () => {
    const renamed = studioPost({ _id: PREDICTABLE, slug: { current: 'renamed-in-studio' } })
    const { job, sanity } = await importAndPublish([renamed])
    expect(job.status).toBe('invalid')
    expect(job.errors[0]).toMatch(/slug or region no longer matches/)
    expect(sanity.calls).toMatchObject({ create: 0, update: 0 })
  })

  it('refuses when the existing post changed identity between validation and publishing', async () => {
    const sanity = mockSanity({ posts: [studioPost()] })
    const t = setup({ docJson: sampleBlogDoc(), sanity })
    const job = await t.pipeline.importDoc(DOC_URL, 'ram')
    expect(job.status).toBe('ready')
    // Validation inside publish still finds it by slug; but the published copy's region was edited.
    const origFull = sanity.getFullPost
    sanity.getFullPost = async (id) => (id === LEGACY ? { ...(await origFull(id)), region: 'global' } : origFull(id))
    await t.pipeline.publish(job.id, 'ram').done
    const j = t.store.get(job.id)
    expect(j.status).toBe('failed')
    expect(j.lastError).toMatchObject({ code: 'TARGET_CHANGED', recoverable: true, stage: 'create' })
    expect(sanity.calls.update).toBe(0)
  })

  it('refuses when another history entry already manages that post (use its Re-update instead)', async () => {
    const sanity = mockSanity({ posts: [studioPost()] })
    const t = setup({ docJson: sampleBlogDoc(), sanity })
    await t.store.create({ sanityDocumentId: LEGACY, status: 'sanity_published', title: 'Imported from Sanity', docUrl: 'https://docs.google.com/document/d/other/edit', documentId: 'other' })
    const job = await t.pipeline.importDoc(DOC_URL, 'ram')
    expect(job.status).toBe('invalid')
    expect(job.errors[0]).toMatch(/already managed in the publishing history as "Imported from Sanity".*Re-update/)
    expect(sanity.calls.update).toBe(0)
  })

  it('publishing the same Doc twice never creates a second document', async () => {
    const t = await importAndPublish([])
    expect(t.final.status).toBe('sanity_published')
    const again = await t.pipeline.importDoc(DOC_URL, 'ram')
    expect(again.status).toBe('invalid') // the first entry manages it — Re-update is the path
    expect(t.sanity.calls.create).toBe(1)
    expect(postsAt(t.sanity.docs)).toHaveLength(1)
  })

  it('Re-update and Delete keep working on a post that was updated in place', async () => {
    const t = await importAndPublish([studioPost()])
    const fetched = await t.pipeline.fetchForReupdate(t.job.id, 'ram')
    expect(fetched.pendingUpdate.errors).toEqual([])
    await t.pipeline.applyReupdate(t.job.id, 'ram')
    // Re-update patches the same document and keeps recording its real ID.
    expect(t.store.get(t.job.id).sanityDocumentId).toBe(LEGACY)
    expect(t.sanity.docs.map((d) => d._id)).toEqual([LEGACY])
    await t.pipeline.deletePost(t.job.id, 'ram')
    expect(t.sanity.docs).toEqual([])
    expect(t.store.get(t.job.id).status).toBe('deleted')
  })
})

describe('resolveExisting', () => {
  const f = { region: 'us', slug: SLUG }
  const row = (id, extra = {}) => ({ _id: id, title: 'T', region: 'us', slug: SLUG, ...extra })

  it('null when nothing matches; one target for a published + draft pair', () => {
    expect(resolveExisting([], f, URL_US)).toBeNull()
    expect(resolveExisting([row(LEGACY, { _rev: 'p1' }), row(`drafts.${LEGACY}`, { _rev: 'd1' })], f, URL_US)).toEqual({ id: LEGACY, title: 'T', hasPublished: true, hasDraft: true, publishedRev: 'p1', draftRev: 'd1' })
  })

  it('ambiguous for two different documents, or an identity mismatch on either copy', () => {
    expect(resolveExisting([row(LEGACY), row(PREDICTABLE)], f, URL_US)).toMatchObject({ ambiguous: true, ids: [LEGACY, PREDICTABLE] })
    expect(resolveExisting([row(LEGACY), row(`drafts.${LEGACY}`, { slug: 'x' })], f, URL_US)).toMatchObject({ ambiguous: true })
    expect(resolveExisting([row(LEGACY, { region: 'global' })], f, URL_US)).toMatchObject({ ambiguous: true })
  })
})

describe('sanityGateway write primitives for in-place updates', () => {
  function fakeClient({ failCommit } = {}) {
    const ops = []
    const tx = {
      patch: (id, p) => (ops.push(['tx.patch', id, p]), tx),
      create: (d) => (ops.push(['tx.create', d]), tx),
      delete: (id) => (ops.push(['tx.delete', id]), tx),
      commit: async () => {
        ops.push(['tx.commit'])
        if (failCommit) throw failCommit
        return {}
      },
    }
    return { ops, client: { transaction: () => tx, fetch: async (q, params) => (ops.push(['fetch', q, params]), []) } }
  }
  const doc = { _id: PREDICTABLE, _type: 'post', slug: { current: SLUG }, region: 'us', title: 'New' }

  it('updatePost (import) guards the published revision, and a confirmed draft by its revision, before deleting it — one transaction', async () => {
    const f = fakeClient()
    await createSanityGateway({}, { client: f.client }).updatePost(LEGACY, doc, { ifRevisionID: 'p1', discardDraftRev: 'd1' })
    expect(f.ops).toEqual([
      ['tx.patch', LEGACY, { set: { title: 'New' }, ifRevisionID: 'p1' }],
      ['tx.patch', `drafts.${LEGACY}`, { ifRevisionID: 'd1', unset: [REVISION_GUARD_FIELD] }],
      ['tx.delete', `drafts.${LEGACY}`],
      ['tx.commit'],
    ])
  })

  it('updatePost (import) without a confirmed draft revision never touches the draft', async () => {
    const f = fakeClient()
    await createSanityGateway({}, { client: f.client }).updatePost(LEGACY, doc, { ifRevisionID: 'p1' })
    expect(f.ops).toEqual([['tx.patch', LEGACY, { set: { title: 'New' }, ifRevisionID: 'p1' }], ['tx.commit']])
  })

  it('a 409 (stale revision) becomes a retryable REVISION_CHANGED — nothing written', async () => {
    const f = fakeClient({ failCommit: Object.assign(new Error('Document has unexpected revision ID'), { statusCode: 409 }) })
    await expect(createSanityGateway({}, { client: f.client }).updatePost(LEGACY, doc, { ifRevisionID: 'p1', discardDraftRev: 'd1' })).rejects.toMatchObject({ code: 'REVISION_CHANGED', recoverable: true })
    const g = fakeClient({ failCommit: Object.assign(new Error('conflict'), { statusCode: 409 }) })
    await expect(createSanityGateway({}, { client: g.client }).publishDraft(LEGACY, { _id: `drafts.${LEGACY}`, _rev: 'd1' }, doc)).rejects.toMatchObject({ code: 'REVISION_CHANGED' })
  })

  it('Re-update’s updatePost (no revision options) is unchanged: a plain patch', async () => {
    const ops = []
    const patch = { set: (x) => (ops.push(['set', x]), patch), unset: (x) => (ops.push(['unset', x]), patch), commit: async () => ops.push(['commit']) }
    await createSanityGateway({}, { client: { patch: (id) => (ops.push(['patch', id]), patch) } }).updatePost(LEGACY, doc)
    expect(ops).toEqual([['patch', LEGACY], ['set', { title: 'New' }], ['commit']])
  })

  it('publishDraft guards the draft revision, creates the published copy under the draft’s ID (draft fields + imported fields) and deletes the draft', async () => {
    const f = fakeClient()
    const draft = { _id: `drafts.${LEGACY}`, _rev: 'd1', _createdAt: 'c', _updatedAt: 'u', _type: 'post', slug: { current: SLUG }, region: 'us', title: 'Old', reviewer: { _ref: 'a' } }
    await createSanityGateway({}, { client: f.client }).publishDraft(LEGACY, draft, doc)
    expect(f.ops).toEqual([
      ['tx.patch', `drafts.${LEGACY}`, { ifRevisionID: 'd1', unset: [REVISION_GUARD_FIELD] }],
      ['tx.create', { _id: LEGACY, _type: 'post', slug: { current: SLUG }, region: 'us', title: 'New', reviewer: { _ref: 'a' } }],
      ['tx.delete', `drafts.${LEGACY}`],
      ['tx.commit'],
    ])
  })

  it('migratePost keeps the old document’s other fields and guards both copies’ revisions in the same transaction', async () => {
    const f = fakeClient()
    const base = { _id: LEGACY, _rev: 'p1', _createdAt: 'c', _updatedAt: 'u', _type: 'post', slug: { current: SLUG }, region: 'global', title: 'Old', reviewer: { _ref: 'a' } }
    await createSanityGateway({}, { client: f.client }).migratePost(LEGACY, doc, { base, ifRevisionID: 'p1', draftRev: 'd1' })
    expect(f.ops).toEqual([
      ['tx.create', { _id: PREDICTABLE, _type: 'post', slug: { current: SLUG }, region: 'us', title: 'New', reviewer: { _ref: 'a' } }],
      ['tx.patch', LEGACY, { ifRevisionID: 'p1', unset: [REVISION_GUARD_FIELD] }],
      ['tx.delete', LEGACY],
      ['tx.patch', `drafts.${LEGACY}`, { ifRevisionID: 'd1', unset: [REVISION_GUARD_FIELD] }],
      ['tx.delete', `drafts.${LEGACY}`],
      ['tx.commit'],
    ])
  })

  it('findConflicts projects revision, region and slug so identity and revisions can be checked', async () => {
    const f = fakeClient()
    await createSanityGateway({}, { client: f.client }).findConflicts('us', SLUG)
    expect(f.ops[0][1]).toContain('_rev')
    expect(f.ops[0][1]).toContain('region, "slug": slug.current')
    expect(f.ops[0][2]).toEqual({ region: 'us', slug: SLUG, id: PREDICTABLE })
  })
})
