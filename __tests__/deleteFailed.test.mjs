// Delete for failed / never-published history entries. All Sanity work here is the
// in-memory mock from fixtures/mocks.mjs — no real dataset is touched.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { doc, para, h } from './fixtures/docs.mjs'
import { setup, mockSiteRoutes } from './fixtures/mocks.mjs'
import { createApp, summarize } from '../src/server/app.mjs'
import { createAuth, hashPassword } from '../src/server/auth.mjs'
import { silentLogger } from '../src/util/log.mjs'
import { PublisherError } from '../src/util/misc.mjs'

const DOC_URL = 'https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit'
const DOC_ID = 'post-global-delete-failed-post'

function blogDoc({ slug = 'delete-failed-post', withSeoDescription = true } = {}) {
  return doc(
    [
      para('Title: Delete Failed Post'),
      para(`Slug: ${slug}`),
      para('Region: Global'),
      para('SEO Title: Delete Failed Post | Rytsense'),
      ...(withSeoDescription ? [para('SEO Description: A description long enough to pass the 110-160 character SEO guidance check for these scenario tests, padded out.')] : []),
      para('Author: Ramkumar Pichandi'),
      para('Category: RCM'),
      para('Banner Image URL: https://res.cloudinary.com/demo/image/upload/banner.png'),
      para('Banner Image Alt: A banner'),
      para('Content'),
      h(2, 'Section one'),
      para('Some paragraph content.'),
    ],
    { revisionId: 'rev-1' },
  )
}

/** Counts every call made on the Sanity mock (reads included). */
function spyOnSanity(sanity) {
  const seen = []
  for (const k of Object.keys(sanity)) {
    if (typeof sanity[k] !== 'function') continue
    const fn = sanity[k]
    sanity[k] = (...args) => {
      seen.push(k)
      return fn.apply(sanity, args)
    }
  }
  return seen
}

async function publishFailedBeforeCreate(t) {
  const imported = await t.pipeline.importDoc(DOC_URL, 'ram')
  expect(imported.status).toBe('ready')
  t.sanity.failCreate = new PublisherError('Sanity create refused', { code: 'SANITY_ERROR', recoverable: true })
  await t.pipeline.publish(imported.id, 'ram').done
  const job = t.store.get(imported.id)
  expect(job.status).toBe('failed')
  expect(job.sanityDocumentId).toBeFalsy()
  return job
}

/** Publish where the document was created but the read-back failed: failed, WITH a Sanity ID. */
async function publishFailedAfterCreate(t) {
  const imported = await t.pipeline.importDoc(DOC_URL, 'ram')
  t.sanity.failGetPublished = true
  await t.pipeline.publish(imported.id, 'ram').done
  t.sanity.failGetPublished = false
  const job = t.store.get(imported.id)
  expect(job.status).toBe('failed')
  expect(job.sanityDocumentId).toBe(DOC_ID)
  return job
}

describe('Delete — failed entries without a Sanity document (history only)', () => {
  it('deletes a failed publish entry and makes no Sanity call of any kind', async () => {
    const t = setup({ docJson: blogDoc(), siteRoutes: mockSiteRoutes() })
    const job = await publishFailedBeforeCreate(t)
    const seen = spyOnSanity(t.sanity)
    const deleteCallsBefore = t.sanity.calls.delete

    const result = await t.pipeline.deletePost(job.id, 'ram')
    expect(result).toEqual({ id: job.id, removed: true })
    expect(t.store.get(job.id)).toBeNull()
    expect(seen).toEqual([]) // not even a read
    expect(t.sanity.calls.delete).toBe(deleteCallsBefore)
  })

  it('deletes import-failed and validation-failed entries', async () => {
    const t = setup({ docJson: blogDoc({ withSeoDescription: false }), siteRoutes: mockSiteRoutes() })
    const invalid = await t.pipeline.importDoc(DOC_URL, 'ram')
    expect(invalid.status).toBe('invalid')

    t.docs.getDocument = async () => {
      throw new PublisherError('The Google Doc could not be opened.', { code: 'DOC_FETCH' })
    }
    const importFailed = await t.pipeline.importDoc(DOC_URL, 'ram')
    expect(importFailed.status).toBe('failed')

    await t.pipeline.deletePost(invalid.id, 'ram')
    await t.pipeline.deletePost(importFailed.id, 'ram')
    expect(t.store.list()).toEqual([])
    expect(t.sanity.calls.delete).toBe(0)
  })

  it('clears the entry\'s pending update / preview data, also on disk, and keeps an audit record', async () => {
    const t = setup({ docJson: blogDoc(), siteRoutes: mockSiteRoutes() })
    const job = await publishFailedBeforeCreate(t)
    t.store.update(job.id, { pendingUpdate: { fetchedAt: 'x', errors: [], diff: { rows: [] }, preview: { bodyHtml: '<p>temp</p>' } } })

    await t.pipeline.deletePost(job.id, 'ram')
    await t.store.flush()
    const onDisk = JSON.parse(fs.readFileSync(path.join(t.dir, 'jobs.json'), 'utf8'))
    expect(onDisk.jobs[job.id]).toBeUndefined()
    expect(JSON.stringify(onDisk.jobs)).not.toMatch(/<p>temp<\/p>/)
    expect(onDisk.removedJobs.at(-1)).toMatchObject({ id: job.id, status: 'failed', removedBy: 'ram' })
    expect(onDisk.removedJobs.at(-1).pendingUpdate).toBeUndefined()
  })

  it('leaves every other history entry untouched', async () => {
    const t = setup({ docJson: blogDoc(), siteRoutes: mockSiteRoutes() })
    const failed = await publishFailedBeforeCreate(t)
    t.sanity.failCreate = null
    t.docs.current = blogDoc({ slug: 'another-post' })
    const other = await t.pipeline.importDoc(DOC_URL, 'ram')
    await t.pipeline.publish(other.id, 'ram').done
    const otherBefore = JSON.parse(JSON.stringify(t.store.get(other.id)))
    expect(otherBefore.status).toBe('sanity_published')

    await t.pipeline.deletePost(failed.id, 'ram')
    expect(t.store.get(other.id)).toEqual(otherBefore)
    expect(t.sanity.docs.find((d) => d._id === 'post-global-another-post')).toBeTruthy()
  })

  it('never deletes the original Google Doc', async () => {
    const t = setup({ docJson: blogDoc(), siteRoutes: mockSiteRoutes() })
    const job = await publishFailedBeforeCreate(t)
    const original = t.docs.current
    await t.pipeline.deletePost(job.id, 'ram')
    expect(t.docs.current).toBe(original)
    expect(Object.keys(t.docs)).toEqual(['current', 'getDocument']) // no delete capability exists
  })

  it('refuses while the entry is still publishing, and the entry stays', async () => {
    const t = setup({ docJson: blogDoc(), siteRoutes: mockSiteRoutes() })
    const imported = await t.pipeline.importDoc(DOC_URL, 'ram')
    const { done } = t.pipeline.publish(imported.id, 'ram')
    await expect(t.pipeline.deletePost(imported.id, 'ram')).rejects.toThrow(/still being processed/i)
    await done
    expect(t.store.get(imported.id)).toBeTruthy()
  })
})

describe('Delete — failed entries that do have a Sanity document', () => {
  it('uses the identity-verified Sanity delete for the exact document and its draft only', async () => {
    const t = setup({ docJson: blogDoc(), siteRoutes: mockSiteRoutes() })
    const job = await publishFailedAfterCreate(t)
    t.sanity.docs.push({ _id: `drafts.${DOC_ID}`, _type: 'post', title: 'draft', region: 'global', slug: { current: 'delete-failed-post' } })
    const unrelated = { _id: 'post-global-unrelated', _type: 'post', title: 'Unrelated', region: 'global', slug: { current: 'unrelated' } }
    t.sanity.docs.push(unrelated)
    const seen = spyOnSanity(t.sanity)

    const updated = await t.pipeline.deletePost(job.id, 'ram')
    expect(seen).toEqual(['getFullPost', 'deletePost'])
    expect(updated).toMatchObject({ status: 'deleted', sanityDocumentId: null, deletedDocumentId: DOC_ID, deletedBy: 'ram', pendingUpdate: null })
    expect(t.sanity.docs.map((d) => d._id)).toEqual(['post-global-unrelated'])
    expect(t.sanity.docs[0]).toEqual(unrelated)
  })

  it('refuses on an identity mismatch and changes nothing', async () => {
    const t = setup({ docJson: blogDoc(), siteRoutes: mockSiteRoutes() })
    const job = await publishFailedAfterCreate(t)
    const idx = t.sanity.docs.findIndex((d) => d._id === DOC_ID)
    t.sanity.docs[idx] = { ...t.sanity.docs[idx], region: 'us' }
    const before = JSON.parse(JSON.stringify(t.store.get(job.id)))

    await expect(t.pipeline.deletePost(job.id, 'ram')).rejects.toMatchObject({ code: 'IDENTITY_MISMATCH' })
    expect(t.sanity.calls.delete).toBe(0)
    expect(t.store.get(job.id)).toEqual(before)
  })

  it('keeps the history entry intact when the Sanity delete fails', async () => {
    const t = setup({ docJson: blogDoc(), siteRoutes: mockSiteRoutes() })
    const job = await publishFailedAfterCreate(t)
    const before = JSON.parse(JSON.stringify(t.store.get(job.id)))
    t.sanity.failDelete = new PublisherError('Sanity refused the delete', { code: 'SANITY_ERROR' })

    await expect(t.pipeline.deletePost(job.id, 'ram')).rejects.toThrow(/Sanity refused the delete/)
    expect(t.store.get(job.id)).toEqual(before)
    expect(t.sanity.docs.find((d) => d._id === DOC_ID)).toBeTruthy()
  })

  it('clears a pending re-update when a published blog is deleted', async () => {
    const t = setup({ docJson: blogDoc(), siteRoutes: mockSiteRoutes() })
    const imported = await t.pipeline.importDoc(DOC_URL, 'ram')
    await t.pipeline.publish(imported.id, 'ram').done
    await t.pipeline.fetchForReupdate(imported.id, 'ram')
    expect(t.store.get(imported.id).pendingUpdate).toBeTruthy()

    const updated = await t.pipeline.deletePost(imported.id, 'ram')
    expect(updated.status).toBe('deleted')
    expect(updated.pendingUpdate).toBeNull()
  })
})

describe('Delete — history table flags', () => {
  const base = { id: 'x', status: 'failed', createdAt: '2026-11-24T00:00:00Z', documentId: 'doc1', docUrl: 'u' }

  it('shows Delete for every failed / finished status, but not mid-import or mid-publish', () => {
    for (const status of ['failed', 'invalid', 'ready', 'sanity_published', 'deleted']) {
      expect(summarize({ ...base, status }).canDelete).toBe(true)
    }
    for (const status of ['importing', 'publishing']) expect(summarize({ ...base, status }).canDelete).toBe(false)
  })

  it('picks the delete kind from the stored Sanity ID, and hides Re-update without a Doc + Sanity mapping', () => {
    expect(summarize(base)).toMatchObject({ canReupdate: false, deleteKind: 'history' })
    expect(summarize({ ...base, sanityDocumentId: DOC_ID })).toMatchObject({ canReupdate: true, deleteKind: 'sanity' })
    expect(summarize({ ...base, sanityDocumentId: DOC_ID, documentId: null }).canReupdate).toBe(false)
  })

  it('dashboard renders the Delete button from canDelete and has the failed-entry modal copy', () => {
    const appJs = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8')
    expect(appJs).toMatch(/j\.canDelete \? el\('button'[^\n]*'Delete'\)/)
    expect(appJs).toContain('Delete Failed Blog Entry?')
    expect(appJs).toContain('publishing entry and its associated temporary data from publisher history. Your original Google Doc will not be deleted.')
  })
})

describe('Delete — HTTP endpoint', () => {
  let server
  let base
  let t
  let cookie
  const secret = 'y'.repeat(40)
  beforeAll(async () => {
    t = setup({ docJson: blogDoc(), siteRoutes: mockSiteRoutes() })
    const auth = createAuth({ accounts: `ram:${hashPassword('a-long-password-1')}`, sessionSecret: secret, secureCookies: false })
    const config = { ...t.config, google: { oauthClientId: 'x', oauthClientSecret: 'y', oauthRefreshToken: 'z' }, sanity: { token: 't' }, sessionSecret: secret, accounts: 'ram:x' }
    server = http.createServer(createApp({ config, auth, pipeline: t.pipeline, store: t.store, docs: t.docs, logger: silentLogger }))
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${server.address().port}`
    const login = await post('/api/login', { name: 'ram', password: 'a-long-password-1' })
    cookie = login.headers.get('set-cookie').split(';')[0]
  })
  afterAll(() => server.close())

  const post = (p, body, headers = {}) =>
    fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-publisher-request': '1', ...headers }, body: JSON.stringify(body) })

  it('requires sign-in', async () => {
    const job = await publishFailedBeforeCreate(t)
    expect((await post(`/api/blog/${job.id}/delete`, {})).status).toBe(401)
    expect(t.store.get(job.id)).toBeTruthy()
  })

  it('ignores a Sanity document ID sent by the browser and removes only the history entry', async () => {
    t.sanity.failCreate = null
    t.docs.current = blogDoc({ slug: 'victim-post' })
    const victim = await t.pipeline.importDoc(DOC_URL, 'ram')
    await t.pipeline.publish(victim.id, 'ram').done
    t.docs.current = blogDoc({ slug: 'failing-post' })
    const failed = await publishFailedBeforeCreate(t)

    const res = await post(`/api/blog/${failed.id}/delete`, { sanityDocumentId: 'post-global-victim-post' }, { cookie })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ id: failed.id, removed: true })
    expect(t.sanity.docs.find((d) => d._id === 'post-global-victim-post')).toBeTruthy()
    expect(t.store.get(victim.id).status).toBe('sanity_published')

    const hist = await (await fetch(base + '/api/blog/history', { headers: { cookie } })).json()
    expect(hist.jobs.some((j) => j.id === failed.id)).toBe(false)
  })
})
