import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { doc, para, h, link as rawLink } from './fixtures/docs.mjs'
import { setup, mockSiteRoutes } from './fixtures/mocks.mjs'

const DOC_URL = 'https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit'

const HEADER = [
  para('Title: Original Title'),
  para('Slug: reupdate-test-post'),
  para('Region: Global'),
  para('SEO Title: Original SEO Title | Rytsense'),
  para('SEO Description: A description long enough to pass the 110-160 character SEO guidance check for these scenario tests, padded out.'),
  para('Author: Ramkumar Pichandi'),
  para('Category: RCM'),
  para('Banner Image URL: https://res.cloudinary.com/demo/image/upload/banner.png'),
  para('Banner Image Alt: A banner'),
  para('Content'),
]

function baseDoc({ title = 'Original Title', seoDescription = 'A description long enough to pass the 110-160 character SEO guidance check for these scenario tests, padded out.', body, revisionId = 'rev-1' } = {}) {
  const header = [
    para(`Title: ${title}`),
    para('Slug: reupdate-test-post'),
    para('Region: Global'),
    para('SEO Title: Original SEO Title | Rytsense'),
    para(`SEO Description: ${seoDescription}`),
    para('Author: Ramkumar Pichandi'),
    para('Category: RCM'),
    para('Banner Image URL: https://res.cloudinary.com/demo/image/upload/banner.png'),
    para('Banner Image Alt: A banner'),
    para('Content'),
  ]
  return doc(
    [
      ...header,
      h(2, 'Section one'),
      ...(body || [para('Original paragraph content.')]),
      para('[CTA_START]'),
      para('HEADING: Explore more'),
      para('BUTTON: Learn More'),
      para('URL: /ai-voice-agent/'),
      para('[CTA_END]'),
      para('[SIDEBAR_CTA_START]'),
      para('HEADING: Ready to talk?'),
      para('BUTTON: Discuss Your AI Project'),
      para('URL: /contact-us/'),
      para('[SIDEBAR_CTA_END]'),
    ],
    { revisionId },
  )
}

/** Imports + publishes the base doc, returning { t, job } with job.sanityDocumentId set. */
async function publishedSetup() {
  const t = setup({ docJson: baseDoc(), siteRoutes: mockSiteRoutes() })
  const imported = await t.pipeline.importDoc(DOC_URL, 'ram')
  expect(imported.status).toBe('ready')
  const { done } = t.pipeline.publish(imported.id, 'ram')
  await done
  const job = t.store.get(imported.id)
  expect(job.status).toBe('sanity_published')
  expect(job.sanityDocumentId).toBe('post-global-reupdate-test-post')
  return { t, job }
}

describe('Re-update — fetching latest content', () => {
  it('fetches the Doc, detects content differences, and stores a pendingUpdate without touching Sanity', async () => {
    const { t, job } = await publishedSetup()
    t.docs.current = baseDoc({ title: 'Updated Title', seoDescription: 'An updated description long enough to pass the 110-160 character SEO guidance check, padded out nicely for this test.', revisionId: 'rev-2' })

    const updated = await t.pipeline.fetchForReupdate(job.id, 'ram')
    expect(updated.pendingUpdate).toBeTruthy()
    expect(updated.pendingUpdate.errors).toEqual([])
    const titleRow = updated.pendingUpdate.diff.rows.find((r) => r.field === 'title')
    expect(titleRow).toMatchObject({ before: 'Original Title', after: 'Updated Title', changed: true })
    expect(updated.pendingUpdate.diff.changedCount).toBeGreaterThan(0)

    // Nothing written to Sanity yet.
    expect(t.sanity.calls.update).toBe(0)
    const stillOriginal = t.sanity.docs.find((d) => d._id === 'post-global-reupdate-test-post')
    expect(stillOriginal.title).toBe('Original Title')
  })

  it('blocks when the re-imported Doc fails validation', async () => {
    const { t, job } = await publishedSetup()
    // Drop the required SEO Description, making the re-import invalid.
    t.docs.current = doc([
      para('Title: Updated Title'),
      para('Slug: reupdate-test-post'),
      para('Region: Global'),
      para('SEO Title: Original SEO Title | Rytsense'),
      para('Author: Ramkumar Pichandi'),
      para('Category: RCM'),
      para('Banner Image URL: https://res.cloudinary.com/demo/image/upload/banner.png'),
      para('Banner Image Alt: A banner'),
      para('Content'),
      h(2, 'Section'),
      para('Some content.'),
    ])
    const updated = await t.pipeline.fetchForReupdate(job.id, 'ram')
    expect(updated.pendingUpdate.errors.length).toBeGreaterThan(0)
    expect(updated.pendingUpdate.errors.join(' ')).toMatch(/SEO Description/)
  })

  it('detects and reports a slug change instead of silently applying it', async () => {
    const { t, job } = await publishedSetup()
    // Change the slug in the Doc.
    const changedSlugDoc = doc([
      para('Title: Original Title'),
      para('Slug: a-totally-different-slug'),
      para('Region: Global'),
      para('SEO Title: Original SEO Title | Rytsense'),
      para('SEO Description: A description long enough to pass the 110-160 character SEO guidance check for these scenario tests, padded out.'),
      para('Author: Ramkumar Pichandi'),
      para('Category: RCM'),
      para('Banner Image URL: https://res.cloudinary.com/demo/image/upload/banner.png'),
      para('Banner Image Alt: A banner'),
      para('Content'),
      h(2, 'Section'),
      para('Some content.'),
    ])
    t.docs.current = changedSlugDoc
    const updated = await t.pipeline.fetchForReupdate(job.id, 'ram')
    expect(updated.pendingUpdate.errors.join(' ')).toMatch(/Slug.*no longer matches/)
  })

  it('refuses a second concurrent fetch for the same blog', async () => {
    const { t, job } = await publishedSetup()
    t.docs.current = baseDoc({ title: 'Updated Title', revisionId: 'rev-2' })
    const p1 = t.pipeline.fetchForReupdate(job.id, 'ram')
    await expect(t.pipeline.fetchForReupdate(job.id, 'ram')).rejects.toThrow(/busy/i)
    await p1
  })
})

describe('Re-update — applying the update', () => {
  it('updates the existing Sanity document in place: same _id, new content, no duplicate created', async () => {
    const { t, job } = await publishedSetup()
    t.docs.current = baseDoc({ title: 'Updated Title', revisionId: 'rev-2' })
    await t.pipeline.fetchForReupdate(job.id, 'ram')

    const before = t.sanity.docs.length
    const updated = await t.pipeline.applyReupdate(job.id, 'ram')
    expect(t.sanity.docs.length).toBe(before) // no duplicate document
    expect(t.sanity.calls.update).toBe(1)
    expect(t.sanity.calls.create).toBe(1) // only the original publish created one

    const doc = t.sanity.docs.find((d) => d._id === 'post-global-reupdate-test-post')
    expect(doc.title).toBe('Updated Title')
    expect(updated.pendingUpdate).toBeNull()
    expect(updated.lastUpdatedAt).toBeTruthy()
    expect(updated.updateHistory).toHaveLength(1)
    expect(updated.updateHistory[0]).toMatchObject({ by: 'ram', status: 'applied' })
  })

  it('preserves the exact Sanity document identity (_id, slug, region)', async () => {
    const { t, job } = await publishedSetup()
    t.docs.current = baseDoc({ title: 'Updated Title', revisionId: 'rev-2' })
    await t.pipeline.fetchForReupdate(job.id, 'ram')
    await t.pipeline.applyReupdate(job.id, 'ram')
    const doc = t.sanity.docs.find((d) => d._id === 'post-global-reupdate-test-post')
    expect(doc._id).toBe('post-global-reupdate-test-post')
    expect(doc.slug.current).toBe('reupdate-test-post')
    expect(doc.region).toBe('global')
  })

  it('preserves native Google Docs hyperlinks and all CTA types through the update', async () => {
    const { t, job } = await publishedSetup()
    t.docs.current = baseDoc({
      title: 'Updated Title',
      revisionId: 'rev-2',
      body: [para(['See our ', rawLink('AI Voice Agent', 'https://rytsensetech.com/ai-voice-agent/'), ' page.'])],
    })
    await t.pipeline.fetchForReupdate(job.id, 'ram')
    await t.pipeline.applyReupdate(job.id, 'ram')
    const doc = t.sanity.docs.find((d) => d._id === 'post-global-reupdate-test-post')

    const linkedBlock = doc.body.find((b) => b._type === 'block' && b.children?.some((c) => c.text === 'AI Voice Agent'))
    expect(linkedBlock).toBeTruthy()
    const span = linkedBlock.children.find((c) => c.text === 'AI Voice Agent')
    const def = linkedBlock.markDefs.find((d) => d._key === span.marks[0])
    expect(def).toMatchObject({ _type: 'link', href: 'https://rytsensetech.com/ai-voice-agent/' })

    expect(doc.body.filter((b) => b._type === 'cta')).toHaveLength(1)
    expect(doc.body.find((b) => b._type === 'cta')).toMatchObject({ title: 'Explore more', buttonHref: '/ai-voice-agent/' })
    expect(doc.sidebarCta).toMatchObject({ heading: 'Ready to talk?', buttonHref: '/contact-us/' })
  })

  it('does not silently discard existing Sanity fields the importer does not manage', async () => {
    const { t, job } = await publishedSetup()
    // Simulate an editor-only field set directly in Sanity Studio.
    const idx = t.sanity.docs.findIndex((d) => d._id === 'post-global-reupdate-test-post')
    t.sanity.docs[idx] = {
      ...t.sanity.docs[idx],
      relatedPosts: [{ _type: 'reference', _ref: 'post-global-some-other-post', _key: 'k1' }],
      coAuthors: [{ _type: 'reference', _ref: 'author-someone-else', _key: 'k2' }],
    }
    t.docs.current = baseDoc({ title: 'Updated Title', revisionId: 'rev-2' })
    await t.pipeline.fetchForReupdate(job.id, 'ram')
    await t.pipeline.applyReupdate(job.id, 'ram')
    const doc = t.sanity.docs.find((d) => d._id === 'post-global-reupdate-test-post')
    expect(doc.relatedPosts).toEqual([{ _type: 'reference', _ref: 'post-global-some-other-post', _key: 'k1' }])
    expect(doc.coAuthors).toEqual([{ _type: 'reference', _ref: 'author-someone-else', _key: 'k2' }])
    expect(doc.title).toBe('Updated Title') // managed field still updates
  })

  it('refuses to apply without fetching first', async () => {
    const { t, job } = await publishedSetup()
    await expect(t.pipeline.applyReupdate(job.id, 'ram')).rejects.toThrow(/fetch the latest content first/i)
  })

  it('refuses to apply when the pending fetch has validation errors', async () => {
    const { t, job } = await publishedSetup()
    t.docs.current = doc([
      para('Title: Updated Title'),
      para('Slug: reupdate-test-post'),
      para('Region: Global'),
      para('SEO Title: Original SEO Title | Rytsense'),
      para('Author: Ramkumar Pichandi'),
      para('Category: RCM'),
      para('Banner Image URL: https://res.cloudinary.com/demo/image/upload/banner.png'),
      para('Banner Image Alt: A banner'),
      para('Content'),
      h(2, 'Section'),
      para('Some content.'),
    ])
    await t.pipeline.fetchForReupdate(job.id, 'ram')
    await expect(t.pipeline.applyReupdate(job.id, 'ram')).rejects.toThrow(/fix the problems/i)
    expect(t.sanity.calls.update).toBe(0)
  })

  it('refuses to apply if the Doc changed again after the fetch (stale apply)', async () => {
    const { t, job } = await publishedSetup()
    t.docs.current = baseDoc({ title: 'Updated Title', revisionId: 'rev-2' })
    await t.pipeline.fetchForReupdate(job.id, 'ram')
    t.docs.current = baseDoc({ title: 'Yet Another Title', revisionId: 'rev-3' })
    await expect(t.pipeline.applyReupdate(job.id, 'ram')).rejects.toThrow(/edited after you fetched/i)
    expect(t.sanity.calls.update).toBe(0)
  })

  it('handles a failed update and records it in history without crashing', async () => {
    const { t, job } = await publishedSetup()
    t.docs.current = baseDoc({ title: 'Updated Title', revisionId: 'rev-2' })
    await t.pipeline.fetchForReupdate(job.id, 'ram')
    t.sanity.failUpdate = Object.assign(new Error('Sanity is down'), { code: 'SANITY_ERROR' })
    await expect(t.pipeline.applyReupdate(job.id, 'ram')).rejects.toThrow(/Sanity is down/)
    const after = t.store.get(job.id)
    expect(after.updateHistory.at(-1)).toMatchObject({ status: 'failed' })
  })
})

function regionChangedDoc({ region = 'HVAC', revisionId = 'rev-2' } = {}) {
  return doc(
    [
      para('Title: Original Title'),
      para('Slug: reupdate-test-post'),
      para(`Region: ${region}`),
      para('SEO Title: Original SEO Title | Rytsense'),
      para('SEO Description: A description long enough to pass the 110-160 character SEO guidance check for these scenario tests, padded out.'),
      para('Author: Ramkumar Pichandi'),
      para('Category: RCM'),
      para('Banner Image URL: https://res.cloudinary.com/demo/image/upload/banner.png'),
      para('Banner Image Alt: A banner'),
      para('Content'),
      h(2, 'Section one'),
      para('Original paragraph content.'),
    ],
    { revisionId },
  )
}

describe('Re-update — changing the region', () => {
  it('allows the region to change: shown as a warning (not an error), with the new URL and a Region row in the diff', async () => {
    const { t, job } = await publishedSetup()
    t.docs.current = regionChangedDoc()
    const fetched = await t.pipeline.fetchForReupdate(job.id, 'ram')
    expect(fetched.pendingUpdate.errors).toEqual([])
    expect(fetched.pendingUpdate.warnings.join(' ')).toMatch(/Region is changing from "global" to "hvac".*hvac\/blog\/reupdate-test-post/)
    const regionRow = fetched.pendingUpdate.diff.rows.find((r) => r.field === 'region')
    expect(regionRow).toMatchObject({ before: 'global', after: 'hvac', changed: true })
    expect(t.sanity.calls.migrate).toBe(0) // nothing written yet
  })

  it('applies a region change by moving the post to a new Sanity document, and returns the .htaccess line to add', async () => {
    const { t, job } = await publishedSetup()
    t.docs.current = regionChangedDoc()
    await t.pipeline.fetchForReupdate(job.id, 'ram')

    const result = await t.pipeline.applyReupdate(job.id, 'ram')
    expect(t.sanity.calls.migrate).toBe(1)
    expect(t.sanity.calls.update).toBe(0) // moved, not patched in place
    expect(t.sanity.docs.find((d) => d._id === 'post-global-reupdate-test-post')).toBeUndefined()

    const moved = t.sanity.docs.find((d) => d._id === 'post-hvac-reupdate-test-post')
    expect(moved).toBeTruthy()
    expect(moved.region).toBe('hvac')
    expect(moved.slug.current).toBe('reupdate-test-post')

    expect(result.region).toBe('hvac')
    expect(result.sanityDocumentId).toBe('post-hvac-reupdate-test-post')
    expect(result.blogUrl).toBe('https://rytsensetech.com/hvac/blog/reupdate-test-post/')
    expect(result.message).toMatch(/Region changed from "global" to "hvac"/)
    expect(result.message).toContain('RewriteRule ^blog/reupdate-test-post/?$ https://rytsensetech.com/hvac/blog/reupdate-test-post/ [R=301,L]')

    const stored = t.store.get(job.id)
    expect(stored.region).toBe('hvac')
    expect(stored.sanityDocumentId).toBe('post-hvac-reupdate-test-post')
    expect(stored.updateHistory.at(-1)).toMatchObject({ by: 'ram', status: 'applied' })
  })

  it('flags a region-change conflict at fetch time, blocking Apply', async () => {
    const { t, job } = await publishedSetup()
    t.sanity.docs.push({ _id: 'post-hvac-reupdate-test-post', _type: 'post', title: "Someone else's post", region: 'hvac', slug: { current: 'reupdate-test-post' }, _createdAt: new Date().toISOString() })
    t.docs.current = regionChangedDoc()
    const fetched = await t.pipeline.fetchForReupdate(job.id, 'ram')
    expect(fetched.pendingUpdate.errors.join(' ')).toMatch(/already exists there/)
    await expect(t.pipeline.applyReupdate(job.id, 'ram')).rejects.toThrow(/Fix the problems/i)
    expect(t.sanity.calls.migrate).toBe(0)
  })

  it('re-checks for a conflict at Apply time too, refusing if one appeared after the fetch', async () => {
    const { t, job } = await publishedSetup()
    t.docs.current = regionChangedDoc()
    await t.pipeline.fetchForReupdate(job.id, 'ram') // destination was free at fetch time
    t.sanity.docs.push({ _id: 'post-hvac-reupdate-test-post', _type: 'post', title: "Someone else's post", region: 'hvac', slug: { current: 'reupdate-test-post' }, _createdAt: new Date().toISOString() })

    await expect(t.pipeline.applyReupdate(job.id, 'ram')).rejects.toThrow(/already exists there/)
    expect(t.sanity.calls.migrate).toBe(0)
    const stored = t.store.get(job.id)
    expect(stored.region).toBe('global')
    expect(stored.sanityDocumentId).toBe('post-global-reupdate-test-post')
    expect(t.sanity.docs.find((d) => d._id === 'post-global-reupdate-test-post')).toBeTruthy()
  })

  it('a region move keeps the fields the importer does not manage (e.g. reviewer, related posts)', async () => {
    const { t, job } = await publishedSetup()
    const old = t.sanity.docs.find((d) => d._id === 'post-global-reupdate-test-post')
    old.reviewer = { _type: 'reference', _ref: 'author-reviewer' }
    old.relatedPosts = [{ _type: 'reference', _ref: 'post-global-other', _key: 'k1' }]
    t.docs.current = regionChangedDoc()
    await t.pipeline.fetchForReupdate(job.id, 'ram')

    await t.pipeline.applyReupdate(job.id, 'ram')
    const moved = t.sanity.docs.find((d) => d._id === 'post-hvac-reupdate-test-post')
    expect(moved.region).toBe('hvac')
    expect(moved.reviewer).toEqual({ _type: 'reference', _ref: 'author-reviewer' })
    expect(moved.relatedPosts).toHaveLength(1)
    expect(t.sanity.lastMigrate.ifRevisionID).toBeTruthy()
  })

  it('a Studio edit to the old post between the final read and the move aborts it — nothing moved or deleted', async () => {
    const { t, job } = await publishedSetup()
    t.docs.current = regionChangedDoc()
    await t.pipeline.fetchForReupdate(job.id, 'ram')
    t.sanity.beforeCommit = async ({ id }) => {
      const d = t.sanity.docs.find((x) => x._id === id)
      if (d) d._rev = 'edited-in-studio'
    }

    await expect(t.pipeline.applyReupdate(job.id, 'ram')).rejects.toMatchObject({ code: 'REVISION_CHANGED' })
    expect(t.sanity.docs.find((d) => d._id === 'post-global-reupdate-test-post')).toBeTruthy()
    expect(t.sanity.docs.find((d) => d._id === 'post-hvac-reupdate-test-post')).toBeUndefined()
    const stored = t.store.get(job.id)
    expect(stored.region).toBe('global')
    expect(stored.sanityDocumentId).toBe('post-global-reupdate-test-post')
  })
})

describe('Delete', () => {
  it('requires a final explicit confirmation action (a direct call) and deletes only the exact selected document', async () => {
    const { t, job } = await publishedSetup()
    const otherDoc = { _id: 'post-global-some-other-post', _type: 'post', title: 'Unrelated post', region: 'global', slug: { current: 'some-other-post' } }
    t.sanity.docs.push(otherDoc)

    const updated = await t.pipeline.deletePost(job.id, 'ram')
    expect(updated.status).toBe('deleted')
    expect(updated.sanityDocumentId).toBeNull()
    expect(updated.deletedAt).toBeTruthy()
    expect(updated.deletedBy).toBe('ram')

    expect(t.sanity.docs.find((d) => d._id === 'post-global-reupdate-test-post')).toBeUndefined()
    // The unrelated document is untouched.
    expect(t.sanity.docs.find((d) => d._id === 'post-global-some-other-post')).toEqual(otherDoc)
  })

  it('never deletes the original Google Doc (no delete capability is ever called on the docs client)', async () => {
    const { t, job } = await publishedSetup()
    const originalDoc = t.docs.current
    await t.pipeline.deletePost(job.id, 'ram')
    expect(t.docs.current).toBe(originalDoc) // untouched
  })

  it('refuses to delete based on a mismatched identity (slug/region drifted from the history record), and does not remove the job', async () => {
    const { t, job } = await publishedSetup()
    const idx = t.sanity.docs.findIndex((d) => d._id === 'post-global-reupdate-test-post')
    t.sanity.docs[idx] = { ...t.sanity.docs[idx], slug: { current: 'a-completely-different-slug' } }
    await expect(t.pipeline.deletePost(job.id, 'ram')).rejects.toThrow(/no longer matches/i)
    expect(t.sanity.docs.find((d) => d._id === 'post-global-reupdate-test-post')).toBeTruthy()
    const after = t.store.get(job.id)
    expect(after.status).toBe('sanity_published') // unchanged — not removed, identity mismatch is never recovery
    expect(after.sanityDocumentId).toBe(job.sanityDocumentId)
  })

  it('displays an error if deletion fails, and the history entry stays intact', async () => {
    const { t, job } = await publishedSetup()
    t.sanity.failDelete = Object.assign(new Error('Sanity refused the delete'), { code: 'SANITY_ERROR' })
    await expect(t.pipeline.deletePost(job.id, 'ram')).rejects.toThrow(/Sanity refused the delete/)
    const after = t.store.get(job.id)
    expect(after.status).toBe('sanity_published') // unchanged — delete did not partially apply
    expect(t.sanity.docs.find((d) => d._id === 'post-global-reupdate-test-post')).toBeTruthy()
  })

  it('recovers when the Sanity document is already gone: removes the stale history entry instead of failing', async () => {
    const { t, job } = await publishedSetup()
    const idx = t.sanity.docs.findIndex((d) => d._id === job.sanityDocumentId)
    t.sanity.docs.splice(idx, 1) // simulate deleting the doc directly in Sanity Studio, out-of-band
    const deleteCallsBefore = t.sanity.calls.delete

    const result = await t.pipeline.deletePost(job.id, 'ram')

    expect(result).toMatchObject({ id: job.id, removed: true })
    expect(result.message).toMatch(/already.*deleted|stale/i)
    expect(t.store.get(job.id)).toBeNull() // the active job entry is gone
    expect(t.sanity.calls.delete).toBe(deleteCallsBefore) // sanity.deletePost() was never called

    await t.store.flush()
    const onDisk = JSON.parse(fs.readFileSync(path.join(t.dir, 'jobs.json'), 'utf8'))
    expect(onDisk.removedJobs.at(-1)).toMatchObject({ id: job.id, reason: 'sanity-document-already-missing', removedBy: 'ram' })
  })

  it('does NOT remove the entry when checking the Sanity document fails for another reason (network/permission error) — only a confirmed-missing document triggers recovery', async () => {
    const { t, job } = await publishedSetup()
    t.sanity.failGetFullPost = Object.assign(new Error('Sanity request timed out'), { code: 'SANITY_NETWORK_ERROR' })
    const deleteCallsBefore = t.sanity.calls.delete

    await expect(t.pipeline.deletePost(job.id, 'ram')).rejects.toThrow(/Sanity request timed out/)

    const after = t.store.get(job.id)
    expect(after.status).toBe('sanity_published') // unchanged — not treated as a missing document
    expect(after.sanityDocumentId).toBe(job.sanityDocumentId)
    expect(t.sanity.calls.delete).toBe(deleteCallsBefore)
  })

  it('refuses re-update for a job that was never published', async () => {
    const t = setup({ docJson: baseDoc(), siteRoutes: mockSiteRoutes() })
    const imported = await t.pipeline.importDoc(DOC_URL, 'ram')
    await expect(t.pipeline.fetchForReupdate(imported.id, 'ram')).rejects.toThrow(/not been published yet/i)
  })
})

describe('Existing publishing functionality keeps working alongside the new actions', () => {
  it('a fresh import + publish still works end to end', async () => {
    const t = setup({ docJson: baseDoc({ title: 'A brand new post' }), siteRoutes: mockSiteRoutes() })
    const imported = await t.pipeline.importDoc(DOC_URL, 'ram')
    expect(imported.status).toBe('ready')
    const { done } = t.pipeline.publish(imported.id, 'ram')
    await done
    const job = t.store.get(imported.id)
    expect(job.status).toBe('sanity_published')
    expect(t.sanity.docs.find((d) => d._id === job.sanityDocumentId)).toBeTruthy()
  })
})
