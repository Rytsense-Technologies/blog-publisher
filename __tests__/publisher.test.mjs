// Acceptance checks for Google Docs → Import → Preview → Publish → Sanity (no website deployment).
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import http from 'node:http'
import { extractElements, runsText } from '../src/parse/extract.mjs'
import { parseBlogDocument } from '../src/parse/blogDoc.mjs'
import { normalizeMeta } from '../src/parse/meta.mjs'
import { listImages, processImages } from '../src/images/imageProcessor.mjs'
import { createJobStore } from '../src/jobs/store.mjs'
import { createApp } from '../src/server/app.mjs'
import { createAuth, hashPassword } from '../src/server/auth.mjs'
import { silentLogger } from '../src/util/log.mjs'
import { setup, mockSanity, format, PNG } from './fixtures/mocks.mjs'
import { sampleBlogDoc } from './fixtures/docs.mjs'

const DOC_URL = 'https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit'

describe('extraction completeness', () => {
  it('every word of the article and FAQs reaches the body or FAQ output (nothing silently dropped)', () => {
    const d = sampleBlogDoc()
    const parts = parseBlogDocument(extractElements(d), format)
    const out = [
      ...parts.body.flatMap((n) => (n.type === 'block' ? [runsText(n.runs)] : n.type === 'table' ? [n.headers.join(' '), ...n.rows.flat(2).map(runsText)] : [n.alt, n.caption])),
      ...parts.faqs.flatMap((f) => [f.question, ...f.answer.map(runsText)]),
    ].join(' ')
    const words = (t) => t.toLowerCase().match(/[a-z0-9%]+/g) || []
    const produced = new Set(words(out))
    // All text after the "Content" marker, minus structural labels the parser consumes.
    const source = d.body.content.slice(1).map((c) => (c.paragraph ? c.paragraph.elements.map((e) => e.textRun?.content || '').join('') : c.table ? JSON.stringify(c.table).replace(/\\n/g, ' ').replace(/"[a-zA-Z]+":/g, ' ') : ''))
    const contentStart = source.findIndex((t) => t.trim() === 'Content') + 1
    const consumed = new Set(['faqs', 'q', 'a', 'image', 'alt', 'caption', 'https', 'images', 'example', 'com', 'chart', 'png', 'textrun', 'content', 'textstyle', 'bold', 'true', 'tablerows', 'tablecells', 'paragraph', 'elements', 'paragraphstyle', 'namedstyletype', 'normal_text', 'normal', 'text'])
    const missing = words(source.slice(contentStart).join(' ')).filter((w) => !produced.has(w) && !consumed.has(w))
    expect(missing).toEqual([])
  })
})

describe('image processing rules', () => {
  const parts = parseBlogDocument(extractElements(sampleBlogDoc()), format)
  const { fields } = normalizeMeta(parts, format)

  it('keeps Cloudinary images external, uploads other and embedded images, and uploads a repeated URL once', async () => {
    const items = listImages(parts, fields)
    const uploads = []
    const r = await processImages(items, {
      fetchImage: async () => PNG,
      uploadImage: async (buf, o) => { uploads.push(o); return `image-${uploads.length}-1x1-png` },
      format,
    })
    expect(r.errors).toEqual([])
    expect(r.banner).toMatchObject({ kind: 'external', url: 'https://res.cloudinary.com/demo/image/upload/banner.png', width: 1200, height: 630 })
    expect(r.showcase).toEqual(r.banner) // same URL → same result, not processed twice
    expect(uploads.map((u) => u.filename)).toEqual(['radiology-workflow-diagram.png', 'denial-rate-chart.png'])
    expect([...r.bodyImages.values()].map((v) => v.kind)).toEqual(['asset', 'asset'])
  })

  it('names the image that failed and returns no partial result for it', async () => {
    const items = listImages(parts, fields)
    const r = await processImages(items, {
      fetchImage: async (url) => { if (url.includes('chart.png')) throw new Error('HTTP 404'); return PNG },
      uploadImage: async () => 'image-x-1x1-png',
      format,
    })
    expect(r.errors).toEqual(['Body image 2 ("Denial rate chart"): HTTP 404'])
    expect(r.bodyImages.size).toBe(1)
  })
})

describe('templates', () => {
  it('a non-default Template line is stored as templateVariant; Default leaves it unset', async () => {
    const t = setup({ docJson: sampleBlogDoc({ meta: { Template: 'RCM v3' } }) })
    const job = await t.pipeline.importDoc(DOC_URL, 'ram')
    await t.pipeline.publish(job.id, 'ram').done
    expect(t.sanity.docs[0].templateVariant).toBe('rcm-v3')
    expect(t.sanity.docs[0].seo).toMatchObject({ _type: 'seoFields', seoTitle: 'AI in Radiology Billing: A Practical Guide | Rytsense' })
  })
})

describe('duplicates and history', () => {
  it('the same slug may exist in the other region (different URL and ID)', async () => {
    const sanity = mockSanity({ posts: [{ _id: 'post-global-ai-radiology-billing-guide', region: 'global', slug: { current: 'ai-radiology-billing-guide' }, title: 'Global one' }] })
    const t = setup({ docJson: sampleBlogDoc(), sanity })
    const job = await t.pipeline.importDoc(DOC_URL, 'ram')
    expect(job.status).toBe('ready')
    await t.pipeline.publish(job.id, 'ram').done
    expect(sanity.docs.map((d) => d._id).sort()).toEqual(['post-global-ai-radiology-billing-guide', 'post-us-ai-radiology-billing-guide'])
  })

  it('history survives a restart and lists newest first', async () => {
    const t = setup({ docJson: sampleBlogDoc() })
    const first = await t.pipeline.importDoc(DOC_URL, 'ram')
    await t.pipeline.publish(first.id, 'ram').done
    await new Promise((r) => setTimeout(r, 5))
    const second = await t.pipeline.importDoc(DOC_URL, 'priya')
    await t.store.flush()
    const reloaded = createJobStore(t.dir)
    expect(reloaded.list().map((j) => j.id)).toEqual([second.id, first.id])
    expect(reloaded.get(first.id)).toMatchObject({ status: 'sanity_published', sanityDocumentId: 'post-us-ai-radiology-billing-guide' })
    expect(reloaded.get(second.id).status).toBe('invalid') // duplicate of the first
  })
})

describe('HTTP: import → preview → publish → SANITY_PUBLISHED', () => {
  let server
  let base
  let cookie
  let t
  const secret = 'z'.repeat(40)
  beforeAll(async () => {
    t = setup({ docJson: sampleBlogDoc() })
    const auth = createAuth({ accounts: `ram:${hashPassword('a-long-password-2')}`, sessionSecret: secret })
    const config = { ...t.config, google: { oauthClientId: 'x', oauthClientSecret: 'y', oauthRefreshToken: 'z' }, sanity: { token: 't' }, sessionSecret: secret, accounts: 'ram:x' }
    server = http.createServer(createApp({ config, auth, pipeline: t.pipeline, store: t.store, docs: t.docs, logger: silentLogger }))
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${server.address().port}`
    const res = await post('/api/login', { name: 'ram', password: 'a-long-password-2' })
    cookie = res.headers.get('set-cookie').split(';')[0]
  })
  afterAll(() => server.close())
  function post(path, body) {
    return fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-publisher-request': '1', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body || {}) })
  }
  const get = (path) => fetch(base + path, { headers: { cookie } })

  it('the session response has no deployment settings', async () => {
    const s = await (await get('/api/session')).json()
    expect(Object.keys(s).sort()).toEqual(['authConfigured', 'missingSettings', 'siteOrigin', 'user'])
  })

  it('preview returns every part the dashboard shows', async () => {
    const job = await (await post('/api/blog/import', { url: DOC_URL })).json()
    const p = await (await get(`/api/blog/${job.id}/preview`)).json()
    expect(p.preview.fields).toMatchObject({ title: 'AI in Radiology Billing: A Practical Guide', slug: 'ai-radiology-billing-guide', region: 'us', authorName: 'Ramkumar Pichandi', categoryName: 'RCM' })
    expect(p.preview.bodyHtml).toMatch(/<h2>Why denials happen<\/h2>[\s\S]*<ol>[\s\S]*<figure>[\s\S]*<table>/)
    expect(p.preview.faqHtml).toMatch(/Does AI replace coders\?[\s\S]*How long does setup take\?/)
    expect(p.preview.images).toHaveLength(4)
    expect(p.preview.links.map((l) => l.type)).toEqual(['link', 'link']) // rcm-guide is not in this mock dataset
    expect(p.blogUrl).toBe('https://rytsensetech.com/us/blog/ai-radiology-billing-guide/')
    expect(Object.keys(p.stages)).toEqual(['fetch', 'extract', 'validate', 'images', 'convert', 'create', 'publish'])
  })

  it('publish returns 202 and the status ends at sanity_published with ID and blog URL in history', async () => {
    const [job] = (await (await get('/api/blog/history')).json()).jobs
    const res = await post(`/api/blog/${job.id}/publish`)
    expect(res.status).toBe(202)
    let status
    for (let i = 0; i < 50; i++) {
      status = await (await get(`/api/blog/${job.id}/status`)).json()
      if (status.status !== 'publishing') break
      await new Promise((r) => setTimeout(r, 20))
    }
    expect(status).toMatchObject({ status: 'sanity_published', sanityDocumentId: 'post-us-ai-radiology-billing-guide', blogUrl: 'https://rytsensetech.com/us/blog/ai-radiology-billing-guide/' })
    const row = (await (await get('/api/blog/history')).json()).jobs[0]
    expect(row).toMatchObject({ status: 'sanity_published', sanityDocumentId: 'post-us-ai-radiology-billing-guide', blogUrl: 'https://rytsensetech.com/us/blog/ai-radiology-billing-guide/', canRetryPublish: false })
    expect(row).not.toHaveProperty('deploy')
    expect(row).not.toHaveProperty('deployStatus')
    expect((await post(`/api/blog/${job.id}/publish`)).status).toBe(409)
  })

  it('the old deployment routes no longer exist', async () => {
    const [job] = (await (await get('/api/blog/history')).json()).jobs
    expect((await post(`/api/blog/${job.id}/retry-deploy`)).status).toBe(404)
    expect((await post(`/api/blog/${job.id}/verify`)).status).toBe(404)
  })
})
