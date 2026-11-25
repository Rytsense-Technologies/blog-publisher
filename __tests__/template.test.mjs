// "Template:" line in the Google Doc → Sanity `templateVariant`. Sanity is the
// in-memory mock (or a fake client) throughout — nothing touches a real dataset.
import { describe, it, expect } from 'vitest'
import { extractElements } from '../src/parse/extract.mjs'
import { parseBlogDocument } from '../src/parse/blogDoc.mjs'
import { normalizeMeta } from '../src/parse/meta.mjs'
import { buildPostDocument } from '../src/sanity/buildPost.mjs'
import { createSanityGateway } from '../src/sanity/sanityGateway.mjs'
import { doc, para, h, sampleBlogDoc } from './fixtures/docs.mjs'
import { format, setup, mockSiteRoutes } from './fixtures/mocks.mjs'

const DOC_URL = 'https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit'
const DOC_ID = 'post-global-how-ai-is-transforming-hvac-industry-2026'

const metaOf = (overrides) => normalizeMeta(parseBlogDocument(extractElements(sampleBlogDoc({ meta: overrides })), format), format)

function hvacDoc({ template, revisionId = 'rev-1' } = {}) {
  return doc(
    [
      para('Title: How AI Is Transforming the HVAC Industry'),
      para('Slug: how-ai-is-transforming-hvac-industry-2026'),
      para('Region: Global'),
      ...(template === undefined ? [] : [para(`Template: ${template}`)]),
      para('SEO Title: How AI Is Transforming the HVAC Industry | Rytsense'),
      para('SEO Description: A description long enough to pass the 110-160 character SEO guidance check for these template scenario tests, padded.'),
      para('Author: Ramkumar Pichandi'),
      para('Category: RCM'),
      para('Banner Image URL: https://res.cloudinary.com/demo/image/upload/banner.png'),
      para('Banner Image Alt: A banner'),
      para('Content'),
      h(2, 'Section one'),
      para('Body paragraph about HVAC.'),
    ],
    { revisionId },
  )
}

async function importAndPublish(t) {
  const imported = await t.pipeline.importDoc(DOC_URL, 'ram')
  expect(imported.status).toBe('ready')
  await t.pipeline.publish(imported.id, 'ram').done
  const job = t.store.get(imported.id)
  expect(job.status).toBe('sanity_published')
  return job
}

const live = (t) => t.sanity.docs.find((d) => d._id === DOC_ID)

describe('Template — standalone publisher configuration', () => {
  it('has matching template aliases and labels', () => {
    const aliasKeys = Object.keys(format.templateAliases).sort()
    const labelKeys = Object.keys(format.templateLabels).sort()

    expect(aliasKeys).toEqual(labelKeys)
    expect(aliasKeys).toEqual(['checklist-v2', 'default', 'rcm-v3'])
  })

  it('defines valid aliases for every template', () => {
    for (const [key, aliases] of Object.entries(format.templateAliases)) {
      expect(aliases.length).toBeGreaterThan(0)
      expect(aliases).toContain(key)
      expect(format.templateLabels[key]).toBeTruthy()
    }
  })
})
describe('Template — parsing the Doc header', () => {
  it('maps valid values (any case, short names and Studio titles) to the schema value', () => {
    expect(metaOf({ Template: 'checklist' }).fields).toMatchObject({ templateVariant: 'checklist-v2', templateFromDoc: true })
    expect(metaOf({ Template: '  Checklist (v2) ' }).fields.templateVariant).toBe('checklist-v2')
    expect(metaOf({ Template: 'RCM' }).fields.templateVariant).toBe('rcm-v3')
    expect(metaOf({ Template: 'rcm-v3' }).fields.templateVariant).toBe('rcm-v3')
    expect(metaOf({ Template: 'Standard' }).fields).toMatchObject({ templateVariant: 'default', templateFromDoc: true })
    expect(metaOf({ Template: undefined, 'Template Variant': 'checklist v2' }).fields.templateVariant).toBe('checklist-v2')
  })

  it('a missing Template line falls back to the default template', () => {
    const r = metaOf({ Template: undefined })
    expect(r.errors).toEqual([])
    expect(r.fields).toMatchObject({ templateVariant: 'default', templateFromDoc: false })
  })

  it('an unknown value is an error naming the valid values — never another template', () => {
    const r = metaOf({ Template: 'magazine' })
    expect(r.fields.templateVariant).toBeNull()
    const msg = r.errors.join(' ')
    expect(msg).toMatch(/Template "magazine" is not a known blog template/)
    for (const v of ['Default ("default"', 'Checklist (v2) ("checklist-v2"', 'RCM (v3) ("rcm-v3"']) expect(msg).toContain(v)
  })

  it('the Template line never ends up in the blog body', () => {
    const parts = parseBlogDocument(extractElements(hvacDoc({ template: 'checklist' })), format)
    const bodyText = JSON.stringify(parts.body)
    expect(bodyText).not.toMatch(/Template/i)
    expect(bodyText).toContain('Body paragraph about HVAC.')
  })
})

describe('Template — import preview and publishing', () => {
  it('shows the detected template in the preview and saves it to templateVariant', async () => {
    const t = setup({ docJson: hvacDoc({ template: 'checklist' }), siteRoutes: mockSiteRoutes() })
    const imported = await t.pipeline.importDoc(DOC_URL, 'ram')
    expect(imported.preview.template).toEqual({ value: 'checklist-v2', label: 'Checklist (v2)', fromDoc: true })
    expect(imported.preview.bodyHtml).not.toMatch(/Template/i)
    await t.pipeline.publish(imported.id, 'ram').done
    expect(live(t).templateVariant).toBe('checklist-v2')
    expect(live(t).slug.current).toBe('how-ai-is-transforming-hvac-industry-2026')
  })

  it('an invalid template blocks publishing and creates nothing in Sanity', async () => {
    const t = setup({ docJson: hvacDoc({ template: 'checklist-v9' }), siteRoutes: mockSiteRoutes() })
    const imported = await t.pipeline.importDoc(DOC_URL, 'ram')
    expect(imported.status).toBe('invalid')
    expect(imported.errors.join(' ')).toMatch(/not a known blog template.*Valid values/)
    expect(() => t.pipeline.publish(imported.id, 'ram')).toThrow(/Fix the problems/)
    expect(t.sanity.calls.create).toBe(0)
  })

  it('older Docs without a Template line still publish with the default (field left unset)', async () => {
    const t = setup({ docJson: hvacDoc(), siteRoutes: mockSiteRoutes() })
    const imported = await t.pipeline.importDoc(DOC_URL, 'ram')
    expect(imported.preview.template).toEqual({ value: 'default', label: 'Default', fromDoc: false })
    await t.pipeline.publish(imported.id, 'ram').done
    expect(live(t)).toBeTruthy()
    expect('templateVariant' in live(t)).toBe(false)
  })

  it('buildPostDocument writes only non-default templates', () => {
    const base = { fields: { title: 'T', slug: 's', region: 'global', seoTitle: 'x', seoDescription: 'y', excerpt: '', bannerImage: null, showcaseImage: null }, authorId: 'a', categoryId: 'c', tagIds: [], body: [], inlineFaq: [], images: {} }
    expect(buildPostDocument({ ...base, fields: { ...base.fields, templateVariant: 'rcm-v3' } }).templateVariant).toBe('rcm-v3')
    expect(buildPostDocument({ ...base, fields: { ...base.fields, templateVariant: 'default' } }).templateVariant).toBeUndefined()
  })
})

describe('Template — Re-update', () => {
  async function reupdate(t, job, template, rev) {
    t.docs.current = hvacDoc({ template, revisionId: rev })
    const fetched = await t.pipeline.fetchForReupdate(job.id, 'ram')
    expect(fetched.pendingUpdate.errors).toEqual([])
    const row = fetched.pendingUpdate.diff.rows.find((r) => r.field === 'templateVariant')
    const before = t.sanity.docs.length
    await t.pipeline.applyReupdate(job.id, 'ram')
    expect(t.sanity.docs.length).toBe(before) // no duplicate
    expect(t.sanity.calls.create).toBe(1)
    expect(live(t)._id).toBe(DOC_ID)
    expect(live(t).slug.current).toBe('how-ai-is-transforming-hvac-industry-2026')
    return row
  }

  it('changes the template when the Doc changes it, shown in the diff first', async () => {
    const t = setup({ docJson: hvacDoc({ template: 'checklist' }), siteRoutes: mockSiteRoutes() })
    const job = await importAndPublish(t)
    const row = await reupdate(t, job, 'rcm', 'rev-2')
    expect(row).toMatchObject({ before: 'checklist-v2', after: 'rcm-v3', changed: true })
    expect(live(t).templateVariant).toBe('rcm-v3')
  })

  it('"Template: Default" switches a checklist post back to the default layout (field cleared)', async () => {
    const t = setup({ docJson: hvacDoc({ template: 'checklist' }), siteRoutes: mockSiteRoutes() })
    const job = await importAndPublish(t)
    const row = await reupdate(t, job, 'Default', 'rev-2')
    expect(row).toMatchObject({ before: 'checklist-v2', after: 'default', changed: true })
    expect(t.sanity.lastUpdate.unset).toEqual(['templateVariant'])
    expect('templateVariant' in live(t)).toBe(false)
  })

  it('a Doc without a Template line keeps the template the post already has (e.g. set in Studio)', async () => {
    const t = setup({ docJson: hvacDoc(), siteRoutes: mockSiteRoutes() })
    const job = await importAndPublish(t)
    live(t).templateVariant = 'rcm-v3' // editor chose it in Sanity Studio
    const row = await reupdate(t, job, undefined, 'rev-2')
    expect(row).toMatchObject({ before: 'rcm-v3', after: 'rcm-v3', changed: false })
    expect(t.sanity.lastUpdate.unset).toEqual([])
    expect(live(t).templateVariant).toBe('rcm-v3')
  })

  it('an invalid template in the Doc blocks the re-update', async () => {
    const t = setup({ docJson: hvacDoc({ template: 'checklist' }), siteRoutes: mockSiteRoutes() })
    const job = await importAndPublish(t)
    t.docs.current = hvacDoc({ template: 'fancy', revisionId: 'rev-2' })
    const fetched = await t.pipeline.fetchForReupdate(job.id, 'ram')
    expect(fetched.pendingUpdate.errors.join(' ')).toMatch(/not a known blog template/)
    await expect(t.pipeline.applyReupdate(job.id, 'ram')).rejects.toThrow(/Fix the problems/)
    expect(t.sanity.calls.update).toBe(0)
    expect(live(t).templateVariant).toBe('checklist-v2')
  })
})

describe('Template — Sanity gateway patch', () => {
  function fakeClient() {
    const ops = []
    const patch = { set: (v) => (ops.push(['set', v]), patch), unset: (v) => (ops.push(['unset', v]), patch), commit: async () => ops.push(['commit']) }
    return { ops, client: { patch: (id) => (ops.push(['patch', id]), patch) } }
  }

  it('unsets only templateVariant, never identity fields, and only when it is not being set', async () => {
    const f = fakeClient()
    const gw = createSanityGateway({}, { client: f.client })
    await gw.updatePost(DOC_ID, { _id: DOC_ID, _type: 'post', slug: { current: 's' }, region: 'global', title: 'T' }, { unset: ['templateVariant', 'slug', '_id', 'region'] })
    expect(f.ops).toEqual([['patch', DOC_ID], ['set', { title: 'T' }], ['unset', ['templateVariant']], ['commit']])

    const g = fakeClient()
    await createSanityGateway({}, { client: g.client }).updatePost(DOC_ID, { title: 'T', templateVariant: 'rcm-v3' }, { unset: ['templateVariant'] })
    expect(g.ops.some(([op]) => op === 'unset')).toBe(false)
  })
})
