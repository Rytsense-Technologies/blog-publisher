// createSanityImport().importFromSanity — generates a Google Doc for an already-published
// Sanity post and adds a History row for it. Also proves the EXISTING pipeline.mjs Re-update/
// Delete logic (unmodified) works on an imported-shaped row, since that's the entire point of
// shaping it the same way a normally-published row looks.
import { describe, it, expect } from 'vitest'
import { doc, para, h } from './fixtures/docs.mjs'
import { setup, mockSanity, mockSiteRoutes, mockDocsWriter } from './fixtures/mocks.mjs'
import { createSanityImport } from '../src/jobs/sanityImport.mjs'
import { loadDocFormat } from '../src/config.mjs'

const format = loadDocFormat()

function samplePost(overrides = {}) {
  return {
    _id: 'post-us-sample-post', _type: 'post', title: 'Sample Post', slug: { current: 'sample-post' }, region: 'us',
    excerpt: 'An excerpt', seo: { seoTitle: 'Sample Post | Rytsense', seoDescription: 'A description long enough to pass the 110-160 character SEO guidance check, padded out some more here.' },
    author: { _ref: 'author-ram' }, primaryCategory: { _ref: 'cat-rcm' }, tags: [],
    bannerImage: { url: 'https://res.cloudinary.com/demo/image/upload/banner.png', alt: 'Banner' },
    body: [{ _type: 'block', _key: 'b1', style: 'normal', markDefs: [], children: [{ _type: 'span', text: 'Hello world.', marks: [] }] }],
    publishedAt: '2026-01-15T00:00:00.000Z',
    ...overrides,
  }
}

function makeImporter({ posts = [samplePost()], docsWriter = mockDocsWriter() } = {}) {
  const sanity = mockSanity({ posts })
  const t = setup({ sanity, docsWriter })
  const sanityImport = createSanityImport({ store: t.store, sanity: t.sanity, docs: t.docs, format, config: t.config, logger: { info() {}, warn() {}, error() {} } })
  return { t, sanityImport, docsWriter }
}

describe('importFromSanity', () => {
  it('creates a Google Doc and a sanity_published history row with the right mapping', async () => {
    const { t, sanityImport, docsWriter } = makeImporter()
    const job = await sanityImport.importFromSanity('post-us-sample-post', 'ram')
    expect(job.status).toBe('sanity_published')
    expect(job.sanityDocumentId).toBe('post-us-sample-post')
    expect(job.documentId).toBe(docsWriter.docsCreated[0].id)
    expect(job.slug).toBe('sample-post')
    expect(job.region).toBe('us')
    expect(job.blogUrl).toBe('https://rytsensetech.com/us/blog/sample-post/')
    expect(job.importedFromSanity).toBe(true)
    expect(Object.values(job.stages).every((s) => s.state === 'skipped')).toBe(true)
    expect(t.store.get(job.id)).toEqual(job)
  })

  it('never calls sanity.createPost/updatePost/deletePost — read-only on the Sanity side', async () => {
    const { t, sanityImport } = makeImporter()
    await sanityImport.importFromSanity('post-us-sample-post', 'ram')
    expect(t.sanity.calls.create).toBe(0)
    expect(t.sanity.calls.update).toBe(0)
    expect(t.sanity.calls.delete).toBe(0)
  })

  it('importing the same post twice is a no-op — no second Doc, no second history row', async () => {
    const { t, sanityImport, docsWriter } = makeImporter()
    const first = await sanityImport.importFromSanity('post-us-sample-post', 'ram')
    const second = await sanityImport.importFromSanity('post-us-sample-post', 'ram')
    expect(second.id).toBe(first.id)
    expect(docsWriter.docsCreated).toHaveLength(1)
    expect(t.store.list()).toHaveLength(1)
  })

  it('404s clearly for a Sanity id that does not exist', async () => {
    const { sanityImport } = makeImporter({ posts: [] })
    await expect(sanityImport.importFromSanity('post-us-missing', 'ram')).rejects.toThrow(/could not be found/)
  })

  it('refuses an id that is not a string, is malformed, or names a draft — before reading Sanity', async () => {
    const { sanityImport } = makeImporter()
    for (const bad of [undefined, 42, ['post-us-sample-post'], { $ne: '' }, '', 'drafts.post-us-sample-post', 'a b']) {
      await expect(sanityImport.importFromSanity(bad, 'ram')).rejects.toMatchObject({ code: 'BAD_REQUEST', status: 400 })
    }
  })

  it('refuses a Sanity document that is not a post', async () => {
    const { sanityImport, t } = makeImporter({ posts: [{ _id: 'author-ram', _type: 'author', name: 'Ram' }] })
    await expect(sanityImport.importFromSanity('author-ram', 'ram')).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(t.store.list()).toHaveLength(0)
  })

  it('two concurrent imports of the same post create one Doc and one history row', async () => {
    const { t, sanityImport, docsWriter } = makeImporter()
    const results = await Promise.allSettled([sanityImport.importFromSanity('post-us-sample-post', 'ram'), sanityImport.importFromSanity('post-us-sample-post', 'priya')])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(results.find((r) => r.status === 'rejected').reason).toMatchObject({ code: 'BUSY', status: 409 })
    expect(docsWriter.docsCreated).toHaveLength(1)
    expect(t.store.list()).toHaveLength(1)
    // The lock is released afterwards: a later import is a normal no-op.
    const again = await sanityImport.importFromSanity('post-us-sample-post', 'ram')
    expect(again.status).toBe('sanity_published')
  })

  it('a crash after the Doc is created is resumed on retry — reuses the same Doc, does not duplicate it', async () => {
    const docsWriter = mockDocsWriter()
    const realBatchUpdate = docsWriter.batchUpdate
    let fail = true
    docsWriter.batchUpdate = async (...args) => {
      if (fail) { fail = false; throw new Error('simulated network drop') }
      return realBatchUpdate(...args)
    }
    const { t, sanityImport } = makeImporter({ docsWriter })

    await expect(sanityImport.importFromSanity('post-us-sample-post', 'ram')).rejects.toThrow(/simulated network drop/)
    const afterCrash = t.store.list()[0]
    expect(afterCrash.status).toBe('failed')
    expect(afterCrash.documentId).toBeTruthy() // the Doc was created before the crash — pointer kept, not lost

    const resumed = await sanityImport.importFromSanity('post-us-sample-post', 'ram')
    expect(resumed.status).toBe('sanity_published')
    expect(resumed.documentId).toBe(afterCrash.documentId) // same Doc reused, not a second one
    expect(docsWriter.docsCreated).toHaveLength(1)
  })
})

describe('an imported row works with the existing (unmodified) Re-update / Delete pipeline', () => {
  async function importedJob() {
    const { t, sanityImport } = makeImporter()
    const job = await sanityImport.importFromSanity('post-us-sample-post', 'ram')
    return { t, job }
  }

  it('is flagged reupdatable/deletable by summarize(), same as a normally-published job', async () => {
    const { job } = await importedJob()
    const { summarize } = await import('../src/server/app.mjs')
    const row = summarize(job)
    expect(row.canReupdate).toBe(true)
    expect(row.canDelete).toBe(true)
    expect(row.deleteKind).toBe('sanity')
  })

  it('Re-update fetches the (now hand-edited) Doc and patches the SAME Sanity document', async () => {
    const { t, job } = await importedJob()
    // Pretend the writer opened the generated Doc and edited it slightly.
    t.docs.current = doc([
      para('Title: Sample Post Updated'),
      para('Slug: sample-post'),
      para('Region: US'),
      para('SEO Title: Sample Post | Rytsense'),
      para('SEO Description: A description long enough to pass the 110-160 character SEO guidance check, padded out some more here.'),
      para('Author: Ramkumar Pichandi'),
      para('Category: RCM'),
      para('Banner Image URL: https://res.cloudinary.com/demo/image/upload/banner.png'),
      para('Banner Image Alt: Banner'),
      para('Content'),
      h(2, 'Section one'),
      para('Updated paragraph content.'),
    ], { revisionId: 'rev-2' })

    const fetched = await t.pipeline.fetchForReupdate(job.id, 'ram')
    expect(fetched.pendingUpdate.errors).toEqual([])
    const applied = await t.pipeline.applyReupdate(job.id, 'ram')
    expect(applied.title).toBe('Sample Post Updated')
    expect(t.sanity.calls.update).toBe(1)
    expect(t.sanity.lastUpdate.id).toBe('post-us-sample-post') // patched, not migrated/recreated
  })

  it('Delete removes the Sanity document and explains the static-site redeploy limitation', async () => {
    const { t, job } = await importedJob()
    const result = await t.pipeline.deletePost(job.id, 'ram')
    expect(t.sanity.calls.delete).toBe(1)
    expect(result.status).toBe('deleted')
    expect(result.message).toMatch(/rebuilt and redeployed/)
  })
})
