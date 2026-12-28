// In-memory stand-ins for Sanity, image download and HTTP. Nothing here touches a network or dataset.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadDocFormat } from '../../src/config.mjs'
import { createJobStore } from '../../src/jobs/store.mjs'
import { createPipeline } from '../../src/jobs/pipeline.mjs'
import { PublisherError } from '../../src/util/misc.mjs'
import { silentLogger } from '../../src/util/log.mjs'

export const format = loadDocFormat()

export function mockSanity({ authors = [{ _id: 'author-ram', name: 'Ramkumar Pichandi' }], categories = [{ _id: 'cat-rcm', title: 'RCM' }], tags = [], posts = [] } = {}) {
  // Every stored document carries a revision (`_rev`) that changes on each write, like Sanity's.
  let revCounter = 0
  const nextRev = () => `rev${++revCounter}`
  const docs = posts.map((d) => ({ _rev: nextRev(), ...d }))
  const revisionChanged = (id) => new PublisherError(`${id} (or its Studio draft) changed in Sanity while publishing. Nothing was written.`, { code: 'REVISION_CHANGED', status: 409, recoverable: true })
  const calls = { create: 0, upload: 0, update: 0, delete: 0, migrate: 0, publishDraft: 0 }
  const s = {
    docs,
    calls,
    failCreate: null,
    failUpload: null,
    failGetPublished: false,
    failGetFullPost: null,
    failUpdate: null,
    failDelete: null,
    failMigrate: null,
    async findAuthor(name) {
      const m = authors.filter((a) => a.name.toLowerCase() === name.toLowerCase())
      if (m.length !== 1) throw new PublisherError(`Author "${name}" was not found in Sanity.`, { code: 'AUTHOR_NOT_FOUND' })
      return m[0]
    },
    async findCategory(name) {
      const m = categories.filter((c) => c.title.toLowerCase() === name.toLowerCase())
      if (m.length !== 1) throw new PublisherError(`Category "${name}" was not found in Sanity.`, { code: 'CATEGORY_NOT_FOUND' })
      return m[0]
    },
    async findPostId(region, slug) {
      return docs.find((d) => d.region === region && d.slug?.current === slug && !d._id.startsWith('drafts.'))?._id || null
    },
    async findConflicts(region, slug) {
      const id = `post-${region}-${slug}`
      return docs
        .filter((d) => (d.region === region && d.slug?.current === slug) || d._id === id || d._id === `drafts.${id}`)
        .map((d) => ({ _id: d._id, _rev: d._rev, title: d.title, _createdAt: d._createdAt, region: d.region, slug: d.slug?.current, publishedAt: d.publishedAt }))
    },
    /** Read-only discovery for the "Import existing Sanity posts" picker — see sanityGateway.listPosts. */
    async listPosts({ region = '', search = '', offset = 0, limit = 20 } = {}) {
      let items = docs.filter((d) => !d._id.startsWith('drafts.'))
      if (region) items = items.filter((d) => d.region === region)
      if (search) items = items.filter((d) => (d.title || '').toLowerCase().includes(search.toLowerCase()))
      items = [...items].sort((a, b) => (b.publishedAt || '').localeCompare(a.publishedAt || ''))
      const total = items.length
      const page = items.slice(offset, offset + limit).map((d) => ({ _id: d._id, title: d.title, region: d.region, slug: d.slug?.current, publishedAt: d.publishedAt, _updatedAt: d._updatedAt }))
      return { items: page, total }
    },
    async getAuthorName(id) {
      return authors.find((a) => a._id === id)?.name || null
    },
    async getCategoryName(id) {
      return categories.find((c) => c._id === id)?.title || null
    },
    async getTagNames(ids) {
      return (ids || []).map((id) => tags.find((t) => t._id === id)?.title).filter(Boolean)
    },
    async getPostRef(id) {
      const d = docs.find((x) => x._id === id)
      return d ? { region: d.region, slug: d.slug?.current } : null
    },
    async getAssetUrl(ref) {
      return ref ? `https://cdn.sanity.io/images/project/dataset/${ref}.png` : null
    },
    async uploadImage(buf, { filename }) {
      calls.upload++
      if (s.failUpload) throw s.failUpload
      return `image-${filename.replace(/\W/g, '')}-10x10-png`
    },
    async createPost(doc) {
      calls.create++
      if (s.failCreate) throw s.failCreate
      if (docs.some((d) => d._id === doc._id)) throw new PublisherError(`A post with ID ${doc._id} already exists in Sanity. Nothing was overwritten.`, { code: 'DUPLICATE', status: 409 })
      docs.push({ ...doc, _rev: nextRev(), _createdAt: new Date().toISOString() })
      return doc
    },
    async getPublished(id) {
      if (s.failGetPublished) throw new PublisherError('Sanity publish check failed', { recoverable: true })
      const d = docs.find((x) => x._id === id)
      return d ? { _id: d._id, title: d.title } : null
    },
    async getFullPost(id) {
      if (s.failGetFullPost) throw s.failGetFullPost
      const d = docs.find((x) => x._id === id)
      return d ? JSON.parse(JSON.stringify(d)) : null
    },
    async updatePost(id, doc, { unset = [], ifRevisionID, discardDraftRev } = {}) {
      calls.update++
      s.lastUpdate = { id, doc, unset, ifRevisionID, discardDraftRev }
      if (s.failUpdate) throw s.failUpdate
      if (s.beforeCommit) await s.beforeCommit({ id })
      const idx = docs.findIndex((d) => d._id === id)
      if (idx < 0) throw new PublisherError(`No document with ID ${id} to update.`, { code: 'NOT_FOUND' })
      // All guards first, like one Sanity transaction: any mismatch applies nothing.
      if (ifRevisionID && docs[idx]._rev !== ifRevisionID) throw revisionChanged(id)
      const draftIdx = docs.findIndex((d) => d._id === `drafts.${id}`)
      if (discardDraftRev && (draftIdx < 0 || docs[draftIdx]._rev !== discardDraftRev)) throw revisionChanged(id)
      const { _id, _type, slug, region, ...patchFields } = doc
      docs[idx] = { ...docs[idx], ...patchFields, _rev: nextRev() }
      for (const f of unset) if (f === 'templateVariant' && !(f in patchFields)) delete docs[idx][f]
      const updated = docs[idx]
      if (discardDraftRev) docs.splice(docs.findIndex((d) => d._id === `drafts.${id}`), 1)
      return updated
    },
    /** Fake of sanityGateway.publishDraft: published copy = draft fields + importer fields; draft removed. */
    async publishDraft(id, draft, doc, { unset = [] } = {}) {
      calls.publishDraft++
      if (s.failPublishDraft) throw s.failPublishDraft
      if (s.beforeCommit) await s.beforeCommit({ id })
      // Guards (one transaction): the draft is still at the revision read; no published copy yet.
      const current = docs.find((d) => d._id === `drafts.${id}`)
      if (!current || current._rev !== draft._rev || docs.some((d) => d._id === id)) throw revisionChanged(id)
      const { _id: _d, _rev, _createdAt, _updatedAt, ...draftFields } = draft
      const { _id, _type, slug, region, ...patchFields } = doc
      const published = { ...draftFields, ...patchFields, _id: id, _type: 'post', _rev: nextRev(), _createdAt: new Date().toISOString() }
      for (const f of unset) if (f === 'templateVariant' && !(f in patchFields)) delete published[f]
      docs.push(published)
      for (let i = docs.length - 1; i >= 0; i--) if (docs[i]._id === `drafts.${id}`) docs.splice(i, 1)
      return published
    },
    async deletePost(id) {
      calls.delete++
      if (s.failDelete) throw s.failDelete
      const before = docs.length
      for (let i = docs.length - 1; i >= 0; i--) {
        if (docs[i]._id === id || docs[i]._id === `drafts.${id}`) docs.splice(i, 1)
      }
      return { deleted: before !== docs.length }
    },
    /** Fake of sanityGateway's migratePost: create the new doc, then remove the old one — same
     * all-or-nothing contract the real Sanity transaction gives (here, just sequential since
     * nothing in the fake can fail partway on its own). */
    async migratePost(oldId, newDoc, { base, ifRevisionID, draftRev, unset = [] } = {}) {
      calls.migrate++
      s.lastMigrate = { oldId, newDoc, base, ifRevisionID, draftRev, unset }
      if (s.failMigrate) throw s.failMigrate
      if (s.beforeCommit) await s.beforeCommit({ id: oldId })
      if (docs.some((d) => d._id === newDoc._id)) throw new PublisherError(`A post with ID ${newDoc._id} already exists in Sanity. Nothing was changed.`, { code: 'DUPLICATE', status: 409 })
      // Revision guards, like the real transaction: a copy edited since it was read aborts everything.
      const old = docs.find((d) => d._id === oldId)
      const draft = docs.find((d) => d._id === `drafts.${oldId}`)
      if (ifRevisionID && (!old || old._rev !== ifRevisionID)) throw revisionChanged(oldId)
      if (draftRev && (!draft || draft._rev !== draftRev)) throw revisionChanged(oldId)
      let created = { ...newDoc }
      if (base) {
        const { _id: _o, _rev, _createdAt, _updatedAt, ...baseFields } = base
        created = { ...baseFields, ...newDoc }
        for (const f of unset) if (f === 'templateVariant' && !(f in newDoc)) delete created[f]
      }
      docs.push({ ...created, _rev: nextRev(), _createdAt: new Date().toISOString() })
      for (let i = docs.length - 1; i >= 0; i--) {
        if (docs[i]._id === oldId || docs[i]._id === `drafts.${oldId}`) docs.splice(i, 1)
      }
      return newDoc
    },
  }
  return s
}

export const PNG = { buffer: Buffer.from('png'), mime: 'image/png', ext: 'png', width: 1200, height: 630, bytes: 3 }

export function mockFetchImage(fail = {}) {
  return async (url) => {
    if (fail[url]) throw new PublisherError(fail[url], { code: 'IMAGE_HTTP' })
    return { ...PNG, finalUrl: url }
  }
}

/**
 * fetch() stand-in for the website's "does this URL already exist?" check at import time.
 * Set `fn.pageExists = true` to make the post URL answer 200. Every call is recorded so tests
 * can prove publishing makes no website requests (no deploy, no live verification).
 */
export function mockFetch() {
  const calls = []
  const fn = async (url, opts = {}) => {
    const u = String(url)
    calls.push({ url: u, method: opts.method || 'GET' })
    if (u.startsWith('https://rytsensetech.com/')) {
      return fn.pageExists ? new Response('<html><body><h1>Existing page</h1></body></html>', { status: 200 }) : new Response('Not found', { status: 404 })
    }
    throw new Error(`Unexpected fetch ${u}`)
  }
  fn.calls = calls
  fn.pageExists = false
  return fn
}

export function setup({ sanity = mockSanity(), docJson, fetchImage = mockFetchImage(), fetchImpl = mockFetch(), siteRoutes = null, docsWriter = null, pipelineOptions = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-test-'))
  const store = createJobStore(dir)
  // docsWriter (see mockDocsWriter() below) is only merged in when a test asks for it, so every
  // other test's `docs` object keeps its exact original shape ({ current, getDocument }) — some
  // tests assert on that shape directly as proof no Drive/Docs write capability was touched.
  const docs = { current: docJson, async getDocument() { return docs.current }, ...(docsWriter || {}) }
  const config = { siteOrigin: 'https://rytsensetech.com' }
  const pipeline = createPipeline({ docs, sanity, fetchImage, format, config, store, logger: silentLogger, siteOrigin: 'https://rytsensetech.com', fetchImpl, pollMs: 1, siteRoutes, ...pipelineOptions })
  return { pipeline, store, sanity, docs, fetchImpl, config, dir }
}

/**
 * In-memory stand-in for the Google Drive/Docs *write* side (createDocument/batchUpdate/
 * getDocumentStructure — see src/google/docsClient.mjs and src/google/docWriter.mjs). Not a
 * faithful Docs API clone: it only tracks enough state (a running end-of-document index, and
 * one fake table's cell start indices per insertTable) for docWriter's own index bookkeeping
 * to be exercised and asserted against — every request it's asked to apply is also recorded
 * verbatim in `batches` for direct assertions.
 */
export function mockDocsWriter() {
  const batches = []
  const docsCreated = []
  let nextId = 1
  let endIndex = 1
  let lastTable = null

  function applyOne(req) {
    if (req.insertText) endIndex += req.insertText.text.length
    else if (req.deleteContentRange) endIndex -= req.deleteContentRange.range.endIndex - req.deleteContentRange.range.startIndex
    else if (req.insertTable) {
      const { rows, columns, location } = req.insertTable
      let idx = location.index + 1
      const cellStarts = []
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < columns; c++) {
          cellStarts.push({ r, c, startIndex: idx })
          idx += 2
        }
      }
      lastTable = { startIndex: location.index, rows, columns, cellStarts }
      endIndex = idx + 1
    }
  }

  return {
    batches,
    docsCreated,
    async createDocument({ title }) {
      const id = `doc-${nextId++}`
      docsCreated.push({ id, title })
      return id
    },
    async batchUpdate(documentId, requests) {
      batches.push({ documentId, requests })
      for (const r of requests) applyOne(r)
      return {}
    },
    async getDocumentStructure() {
      const content = []
      if (endIndex > 1) content.push({ startIndex: 1, endIndex, paragraph: {} })
      if (lastTable) {
        content.push({
          startIndex: lastTable.startIndex,
          endIndex,
          table: {
            tableRows: Array.from({ length: lastTable.rows }, (_, r) => ({
              tableCells: Array.from({ length: lastTable.columns }, (_, c) => ({
                content: [{ startIndex: lastTable.cellStarts.find((cs) => cs.r === r && cs.c === c).startIndex }],
              })),
            })),
          },
        })
      }
      return { body: { content } }
    },
  }
}

/** A small, realistic Set of site paths for internal-link / CTA destination tests. */
export function mockSiteRoutes(extra = []) {
  return new Set(['/contact-us/', '/ai-voice-agent/', '/nemt/book-a-demo/', '/hvac/voice-ai-free-trial/', ...extra])
}
