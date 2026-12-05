import { describe, it, expect } from 'vitest'
import { sampleBlogDoc } from './fixtures/docs.mjs'
import { setup, mockSanity, mockFetch, mockFetchImage } from './fixtures/mocks.mjs'
import { getConfig, missingSettings } from '../src/config.mjs'
import { PublisherError } from '../src/util/misc.mjs'

const DOC_URL = 'https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit'

async function imported(opts = {}) {
  const t = setup({ docJson: sampleBlogDoc(), ...opts })
  const job = await t.pipeline.importDoc(DOC_URL, 'ram')
  return { ...t, job }
}

describe('import + preview', () => {
  it('imports a valid document as ready, with preview and URL', async () => {
    const { job } = await imported()
    expect(job.errors).toEqual([])
    expect(job.status).toBe('ready')
    expect(job.blogUrl).toBe('https://rytsensetech.com/us/blog/ai-radiology-billing-guide/')
    expect(job.preview.sanityDocumentId).toBe('post-us-ai-radiology-billing-guide')
    expect(job.preview.images.map((i) => i.ok)).toEqual([true, true, true, true])
    expect(job.preview.bodyHtml).toContain('<h2>Why denials happen</h2>')
    expect(job.preview.faqCount).toBe(2)
    expect(job.stages.validate.state).toBe('done')
  })

  it('escapes document text in the preview HTML', async () => {
    const t = setup({ docJson: sampleBlogDoc({ extra: [] }) })
    t.docs.current.body.content.push({ paragraph: { elements: [{ textRun: { content: '<script>alert(1)</script>\n' } }], paragraphStyle: { namedStyleType: 'NORMAL_TEXT' } } })
    const job = await t.pipeline.importDoc(DOC_URL, 'ram')
    // The paragraph lands in the FAQ section (it follows the FAQs heading); both previews are escaped.
    const html = job.preview.bodyHtml + job.preview.faqHtml
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;')
  })

  it('marks unknown authors/categories as problems', async () => {
    const { job } = await imported({ sanity: mockSanity({ authors: [] }) })
    expect(job.status).toBe('invalid')
    expect(job.errors.join(' ')).toMatch(/Author "Ramkumar Pichandi" was not found/)
  })

  it('prevents duplicate slug + region before publishing', async () => {
    const sanity = mockSanity({ posts: [{ _id: 'post-us-ai-radiology-billing-guide', _type: 'post', region: 'us', slug: { current: 'ai-radiology-billing-guide' }, title: 'Old' }] })
    const { job } = await imported({ sanity })
    expect(job.status).toBe('invalid')
    expect(job.errors[0]).toMatch(/already uses this URL/)
  })

  it('also refuses a slug used only by a draft', async () => {
    const sanity = mockSanity({ posts: [{ _id: 'drafts.post-us-ai-radiology-billing-guide', region: 'us', slug: { current: 'ai-radiology-billing-guide' }, title: 'Draft' }] })
    const { job } = await imported({ sanity })
    expect(job.errors[0]).toMatch(/already uses this URL/)
  })

  it('refuses a URL that already exists on the website (legacy page)', async () => {
    const fetchImpl = mockFetch()
    fetchImpl.pageExists = true
    const { job } = await imported({ fetchImpl })
    expect(job.errors[0]).toMatch(/already exists on the website/)
  })

  it('reports unreachable images during import', async () => {
    const { job } = await imported({ fetchImage: mockFetchImage({ 'https://images.example.com/chart.png': 'Image download failed (HTTP 404)' }) })
    expect(job.status).toBe('invalid')
    expect(job.errors.join(' ')).toMatch(/Body image 2.*HTTP 404/)
  })

  it('records a fetch failure as a retryable failed job', async () => {
    const t = setup({ docJson: sampleBlogDoc() })
    t.docs.getDocument = async () => { throw new PublisherError('Share the Google Doc with bot@x', { code: 'DOC_NOT_ACCESSIBLE' }) }
    const job = await t.pipeline.importDoc(DOC_URL, 'ram')
    expect(job.status).toBe('failed')
    expect(job.stages.fetch.state).toBe('failed')
  })

  it('records an analysis failure that happens AFTER parsing succeeded against the validate stage, not extraction — and keeps the original error', async () => {
    const sanity = mockSanity()
    sanity.findConflicts = async () => { throw new Error('Sanity conflict check timed out') }
    const t = setup({ docJson: sampleBlogDoc(), sanity })
    const job = await t.pipeline.importDoc(DOC_URL, 'ram')
    expect(job.status).toBe('failed')
    expect(job.lastError.message).toBe('Sanity conflict check timed out') // original error, untouched
    expect(job.stages.extract.state).toBe('done') // parsing itself succeeded — not mislabelled
    expect(job.stages.validate.state).toBe('failed')
    expect(job.stages.validate.message).toBe('Sanity conflict check timed out')
    expect(job.preview).toBeUndefined() // no preview was ever built
  })

  it('still reports the validate stage correctly, without losing or altering the error, when the thrown error is frozen (non-extensible)', async () => {
    const sanity = mockSanity()
    const frozenErr = Object.freeze(Object.assign(new Error('Sanity link lookup refused'), { code: 'SANITY_ERROR', recoverable: true }))
    // sampleBlogDoc()'s body already contains an internal link, which buildLinkMap() resolves
    // via findPostId() — exactly the call this test needs to fail.
    sanity.findPostId = async () => { throw frozenErr }
    const t = setup({ docJson: sampleBlogDoc(), sanity })
    // Assigning a property to a frozen error throws in strict-mode ESM — importDoc() must not
    // crash with that instead of handling the original error.
    const job = await t.pipeline.importDoc(DOC_URL, 'ram')
    expect(job.status).toBe('failed')
    expect(job.lastError.message).toBe('Sanity link lookup refused') // original error, untouched
    expect(job.lastError.code).toBe('SANITY_ERROR')
    expect(job.stages.extract.state).toBe('done')
    expect(job.stages.validate.state).toBe('failed')
    expect(job.stages.validate.message).toBe('Sanity link lookup refused')
    expect(Object.isFrozen(frozenErr)).toBe(true) // never mutated
    expect(frozenErr.message).toBe('Sanity link lookup refused')
    expect(frozenErr.code).toBe('SANITY_ERROR')
    expect(frozenErr.recoverable).toBe(true)
    expect('stage' in frozenErr).toBe(false) // no property was ever added to it
  })
})

describe('publishing', () => {
  it('creates the published Sanity document and marks the job SANITY_PUBLISHED', async () => {
    const { pipeline, job, sanity, store } = await imported()
    const { done } = pipeline.publish(job.id, 'ram')
    await done
    const after = store.get(job.id)
    expect(after.status).toBe('sanity_published')
    expect(after.sanityDocumentId).toBe('post-us-ai-radiology-billing-guide')
    expect(sanity.calls.create).toBe(1)
    const doc = sanity.docs[0]
    expect(doc._id).not.toMatch(/^drafts\./)
    // Cloudinary banner stays external; the embedded + other-host body images are uploaded.
    expect(doc.bannerImage).toEqual({ url: 'https://res.cloudinary.com/demo/image/upload/banner.png', alt: 'Radiologist reviewing a scan' })
    expect(doc.body.filter((b) => b._type === 'image')).toHaveLength(2)
    expect(sanity.calls.upload).toBe(2)
    expect(doc.inlineFaq).toHaveLength(2)
    expect(Object.keys(after.stages)).toEqual(['fetch', 'extract', 'validate', 'images', 'convert', 'create', 'publish'])
    expect(Object.values(after.stages).map((s) => s.state)).toEqual(['done', 'done', 'done', 'done', 'done', 'done', 'done'])
  })

  it('makes no website requests after publishing (no deployment, no live check)', async () => {
    const { pipeline, job, fetchImpl, store } = await imported()
    const before = fetchImpl.calls.length
    await pipeline.publish(job.id, 'ram').done
    expect(store.get(job.id).status).toBe('sanity_published')
    expect(fetchImpl.calls.length).toBe(before)
  })

  it('blocks double publishing (idempotency)', async () => {
    const { pipeline, job, sanity } = await imported()
    const first = pipeline.publish(job.id, 'ram')
    expect(() => pipeline.publish(job.id, 'ram')).toThrow(/already running/)
    await first.done
    expect(() => pipeline.publish(job.id, 'ram')).toThrow(/already published/)
    expect(sanity.calls.create).toBe(1)
  })

  it('a second import of the same doc cannot create a second post', async () => {
    const t = await imported()
    await t.pipeline.publish(t.job.id, 'ram').done
    const again = await t.pipeline.importDoc(DOC_URL, 'ram')
    expect(again.status).toBe('invalid')
    expect(() => t.pipeline.publish(again.id, 'ram')).toThrow(/Fix the problems/)
    expect(t.sanity.calls.create).toBe(1)
  })

  it('stops when the Google Doc changed after the preview', async () => {
    const { pipeline, job, store, docs, sanity } = await imported()
    docs.current = { ...docs.current, revisionId: 'rev-2' }
    await pipeline.publish(job.id, 'ram').done
    expect(store.get(job.id).status).toBe('failed')
    expect(store.get(job.id).lastError.message).toMatch(/edited after the preview/)
    expect(sanity.calls.create).toBe(0)
  })

  it('image upload failure stops before any document is created, and retry works', async () => {
    const { pipeline, job, store, sanity } = await imported()
    sanity.failUpload = new PublisherError('Sanity image upload failed: timeout', { recoverable: true })
    await pipeline.publish(job.id, 'ram').done
    let j = store.get(job.id)
    expect(j.status).toBe('failed')
    expect(j.stages.images.state).toBe('failed')
    expect(j.lastError.recoverable).toBe(true)
    expect(sanity.calls.create).toBe(0)
    sanity.failUpload = null
    await pipeline.publish(job.id, 'ram').done
    j = store.get(job.id)
    expect(j.status).toBe('sanity_published')
    expect(sanity.calls.create).toBe(1)
  })

  it('Sanity create failure is recoverable and the retry creates exactly one post', async () => {
    const { pipeline, job, store, sanity } = await imported()
    sanity.failCreate = new PublisherError('Sanity document creation failed: 503', { recoverable: true })
    await pipeline.publish(job.id, 'ram').done
    expect(store.get(job.id).stages.create.state).toBe('failed')
    sanity.failCreate = null
    await pipeline.publish(job.id, 'ram').done
    expect(store.get(job.id).status).toBe('sanity_published')
    expect(sanity.docs).toHaveLength(1)
  })

  it('a 409 from Sanity (post appeared meanwhile) is a non-retryable duplicate', async () => {
    const { pipeline, job, store, sanity } = await imported()
    sanity.failCreate = new PublisherError('A post with ID post-us-x already exists in Sanity. Nothing was overwritten.', { code: 'DUPLICATE', status: 409 })
    await pipeline.publish(job.id, 'ram').done
    const j = store.get(job.id)
    expect(j.status).toBe('failed')
    expect(j.lastError.recoverable).toBe(false)
    expect(() => pipeline.publish(job.id, 'ram')).toThrow(/cannot be retried/)
  })

  it('recovers when the document was created but the job did not record it', async () => {
    const { pipeline, job, store, sanity } = await imported()
    sanity.failGetPublished = true
    await pipeline.publish(job.id, 'ram').done
    let j = store.get(job.id)
    expect(j.status).toBe('failed')
    expect(j.sanityDocumentId).toBe('post-us-ai-radiology-billing-guide')
    sanity.failGetPublished = false
    await pipeline.publish(job.id, 'ram').done
    j = store.get(job.id)
    expect(j.status).toBe('sanity_published')
    expect(sanity.calls.create).toBe(1)
  })
})

describe('Sanity-only publishing', () => {
  it('records the Sanity document ID, blog URL, publisher and time', async () => {
    const { pipeline, job, store } = await imported()
    await pipeline.publish(job.id, 'ram').done
    const j = store.get(job.id)
    expect(j).toMatchObject({
      status: 'sanity_published',
      sanityDocumentId: 'post-us-ai-radiology-billing-guide',
      blogUrl: 'https://rytsensetech.com/us/blog/ai-radiology-billing-guide/',
      slug: 'ai-radiology-billing-guide',
      region: 'us',
      publishedBy: 'ram',
      lastError: null,
    })
    expect(new Date(j.publishedAt).getTime()).toBeGreaterThan(Date.now() - 60000)
    expect(j.stages.publish).toMatchObject({ state: 'done', message: 'Published in Sanity' })
  })

  it('global posts get /blog/<slug>/ and a post-global- ID', async () => {
    const t = setup({ docJson: sampleBlogDoc({ meta: { Region: 'Global', Slug: 'global-guide' } }) })
    const job = await t.pipeline.importDoc(DOC_URL, 'ram')
    expect(job.blogUrl).toBe('https://rytsensetech.com/blog/global-guide/')
    await t.pipeline.publish(job.id, 'ram').done
    expect(t.store.get(job.id).sanityDocumentId).toBe('post-global-global-guide')
    expect(t.sanity.docs[0]).toMatchObject({ _id: 'post-global-global-guide', region: 'global', slug: { current: 'global-guide' } })
  })

  it('the published document keeps the existing schema shape (no publisher-only fields)', async () => {
    const { pipeline, job, sanity } = await imported()
    await pipeline.publish(job.id, 'ram').done
    const keys = Object.keys(sanity.docs[0]).filter((k) => k !== '_createdAt').sort()
    expect(keys).toEqual([
      '_id', '_type', 'articleType', 'author', 'bannerImage', 'body', 'excerpt', 'inlineFaq', 'primaryCategory',
      'publishedAt', 'readingTimeMinutes', 'region', 'seo', 'showcaseImage', 'slug', 'title', 'wordCount',
    ])
  })

  it('refuses to publish or re-validate a job that is already in Sanity', async () => {
    const { pipeline, job } = await imported()
    await pipeline.publish(job.id, 'ram').done
    expect(() => pipeline.publish(job.id, 'ram')).toThrow(/already published in Sanity/)
    await expect(pipeline.revalidate(job.id)).rejects.toThrow(/already in Sanity/)
  })

  it('refuses to publish a job with validation problems', async () => {
    const { pipeline, job, sanity } = await imported({ sanity: mockSanity({ categories: [] }) })
    expect(job.status).toBe('invalid')
    expect(() => pipeline.publish(job.id, 'ram')).toThrow(/Fix the problems/)
    expect(sanity.calls.create).toBe(0)
  })

  it('re-validate picks up fixes made in the Google Doc', async () => {
    const t = setup({ docJson: sampleBlogDoc({ meta: { Author: 'Nobody' } }) })
    const job = await t.pipeline.importDoc(DOC_URL, 'ram')
    expect(job.status).toBe('invalid')
    t.docs.current = sampleBlogDoc({ revisionId: 'rev-2' })
    const again = await t.pipeline.revalidate(job.id)
    expect(again.status).toBe('ready')
    expect(again.revisionId).toBe('rev-2')
    await t.pipeline.publish(job.id, 'ram').done
    expect(t.store.get(job.id).status).toBe('sanity_published')
  })

  it('a crash while publishing becomes a retryable failure', async () => {
    const { pipeline, job, store, sanity } = await imported()
    sanity.findAuthor = async () => { throw new Error('socket hang up') }
    await pipeline.publish(job.id, 'ram').done
    const j = store.get(job.id)
    expect(j.status).toBe('failed')
    expect(j.lastError.recoverable).toBe(true)
    expect(sanity.calls.create).toBe(0)
  })

  it('exposes only import/re-validate/publish and Sanity re-update/delete (no deploy or live-check actions)', async () => {
    const { pipeline } = await imported()
    expect(Object.keys(pipeline).sort()).toEqual(['applyReupdate', 'deletePost', 'fetchForReupdate', 'importDoc', 'linkExisting', 'publish', 'revalidate'])
  })
})

describe('configuration', () => {
  it('needs no hosting, FTP or GitHub settings', () => {
    const c = getConfig({})
    expect(c.deploy).toBeUndefined()
    const m = missingSettings(c).join(' ')
    expect(m).not.toMatch(/DEPLOY|GITHUB|FTP|NETLIFY/)
    expect(m).toMatch(/GOOGLE_OAUTH_CLIENT_ID/)
    expect(m).toMatch(/SANITY_WRITE_TOKEN/)
  })
  it('uses SITE_ORIGIN for the generated blog URL', () => {
    expect(getConfig({ SITE_ORIGIN: 'https://rytsensetech.com/' }).siteOrigin).toBe('https://rytsensetech.com')
  })
})

describe('linking a Doc to an existing Sanity post (URL already taken)', () => {
  const LEGACY = 'b9ceece6-1ff6-4ba0-ba6f-7bccef7baec7'
  const legacyPost = (extra = {}) => ({ _id: LEGACY, _type: 'post', region: 'us', slug: { current: 'ai-radiology-billing-guide' }, title: 'Old', publishedAt: '2026-01-02T00:00:00.000Z', ...extra })

  it('stores the conflicting post on the invalid job so the dashboard can offer the link', async () => {
    const { job } = await imported({ sanity: mockSanity({ posts: [legacyPost()] }) })
    expect(job.status).toBe('invalid')
    expect(job.conflicts).toEqual([{ _id: LEGACY, title: 'Old' }])
  })

  it('links the job to the existing post without writing to Sanity, then Re-update works on it', async () => {
    const sanity = mockSanity({ posts: [legacyPost(), { ...legacyPost(), _id: `drafts.${LEGACY}` }] })
    const { pipeline, job } = await imported({ sanity })
    const writes = []
    for (const m of ['createPost', 'updatePost', 'deletePost']) if (sanity[m]) { const orig = sanity[m]; sanity[m] = async (...a) => { writes.push(m); return orig(...a) } }

    const { job: linked, message } = await pipeline.linkExisting(job.id, 'ram')
    expect(linked).toMatchObject({ status: 'sanity_published', sanityDocumentId: LEGACY, publishedAt: '2026-01-02T00:00:00.000Z', errors: [], conflicts: [] })
    expect(message).toMatch(/draft changes/)
    expect(writes).toEqual([])

    const fetched = await pipeline.fetchForReupdate(job.id, 'ram')
    expect(fetched.pendingUpdate.errors).toEqual([])
  })

  it('refuses when the URL is only used by a Studio draft', async () => {
    const draftOnly = { ...legacyPost(), _id: `drafts.${LEGACY}` }
    const { pipeline, job } = await imported({ sanity: mockSanity({ posts: [draftOnly] }) })
    await expect(pipeline.linkExisting(job.id, 'ram')).rejects.toMatchObject({ code: 'DRAFT_ONLY' })
  })

  it('refuses when another history row already tracks that post', async () => {
    const { pipeline, store, job } = await imported({ sanity: mockSanity({ posts: [legacyPost()] }) })
    await store.create({ sanityDocumentId: LEGACY, status: 'sanity_published', title: 'Imported earlier', documentId: 'x' })
    await expect(pipeline.linkExisting(job.id, 'ram')).rejects.toMatchObject({ code: 'ALREADY_TRACKED' })
  })

  it('refuses when nothing uses the URL any more', async () => {
    const sanity = mockSanity({ posts: [legacyPost()] })
    const { pipeline, job } = await imported({ sanity })
    sanity.findConflicts = async () => []
    await expect(pipeline.linkExisting(job.id, 'ram')).rejects.toMatchObject({ code: 'NO_CONFLICT' })
  })
})
