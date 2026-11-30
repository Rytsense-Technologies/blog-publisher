// buildDocPlan() — the inverse of toPortableText() (src/convert/portableText.mjs). Turns a full
// Sanity `post` document back into the doc-plan src/google/docWriter.mjs writes into a Google
// Doc. No network: `sanity` here is a tiny hand-rolled fake, not the real gateway.
import { describe, it, expect } from 'vitest'
import { buildDocPlan } from '../src/convert/fromPortableText.mjs'

function fakeSanity({ postRefs = {}, assetUrls = {} } = {}) {
  return {
    async getPostRef(id) { return postRefs[id] || null },
    async getAssetUrl(ref) { return assetUrls[ref] || null },
  }
}

const block = (text, opts = {}) => ({
  _type: 'block',
  _key: 'k1',
  style: opts.style || 'normal',
  listItem: opts.listItem,
  level: opts.level,
  markDefs: opts.markDefs || [],
  children: [{ _type: 'span', text, marks: opts.marks || [] }],
})

describe('buildDocPlan — metadata', () => {
  it('maps title/slug/region/seo/excerpt/dates and resolved names', async () => {
    const post = {
      title: 'A Guide', slug: { current: 'a-guide' }, region: 'hvac',
      seo: { seoTitle: 'SEO Title', seoDescription: 'SEO Description', focusKeyword: 'kw' },
      excerpt: 'Short summary', publishedAt: '2026-03-05T10:00:00.000Z', body: [],
    }
    const plan = await buildDocPlan(post, { sanity: fakeSanity(), siteOrigin: 'https://rytsensetech.com', authorName: 'Ramkumar Pichandi', categoryName: 'RCM', tagNames: ['RCM', 'Denials'] })
    expect(plan.metadata).toMatchObject({
      title: 'A Guide', slug: 'a-guide', region: 'hvac', seoTitle: 'SEO Title', seoDescription: 'SEO Description',
      excerpt: 'Short summary', author: 'Ramkumar Pichandi', category: 'RCM', tags: 'RCM, Denials', focusKeyword: 'kw', publishedAt: '2026-03-05',
    })
  })

  it('resolves banner/showcase images from either an uploaded asset or an external URL', async () => {
    const post = {
      title: 'T', slug: { current: 's' }, region: 'global', body: [],
      bannerImage: { asset: { asset: { _ref: 'image-abc' } }, alt: 'Banner alt' },
      showcaseImage: { url: 'https://res.cloudinary.com/x/card.png', alt: 'Card alt' },
    }
    const sanity = fakeSanity({ assetUrls: { 'image-abc': 'https://cdn.sanity.io/images/p/d/abc.png' } })
    const plan = await buildDocPlan(post, { sanity, siteOrigin: 'https://rytsensetech.com' })
    expect(plan.metadata.bannerImageUrl).toBe('https://cdn.sanity.io/images/p/d/abc.png')
    expect(plan.metadata.bannerImageAlt).toBe('Banner alt')
    expect(plan.metadata.showcaseImageUrl).toBe('https://res.cloudinary.com/x/card.png')
    expect(plan.metadata.showcaseImageAlt).toBe('Card alt')
  })

  it('omits showcase metadata entirely when the post has none', async () => {
    const post = { title: 'T', slug: { current: 's' }, region: 'global', body: [] }
    const plan = await buildDocPlan(post, { sanity: fakeSanity(), siteOrigin: 'https://rytsensetech.com' })
    expect(plan.metadata.showcaseImageUrl).toBe('')
  })
})

describe('buildDocPlan — body', () => {
  it('maps headings, paragraphs and list items with their marks', async () => {
    const post = {
      body: [
        block('Section One', { style: 'h2' }),
        block('Sub section', { style: 'h3' }),
        block('Bold and italic', { marks: ['strong', 'em'] }),
        block('First item', { listItem: 'bullet', level: 1 }),
        block('Second item', { listItem: 'number', level: 1 }),
      ],
    }
    const plan = await buildDocPlan(post, { sanity: fakeSanity(), siteOrigin: 'https://rytsensetech.com' })
    expect(plan.body).toEqual([
      { kind: 'heading', level: 2, runs: [{ text: 'Section One' }] },
      { kind: 'heading', level: 3, runs: [{ text: 'Sub section' }] },
      { kind: 'paragraph', runs: [{ text: 'Bold and italic', bold: true, italic: true }] },
      { kind: 'list', ordered: false, level: 1, runs: [{ text: 'First item' }] },
      { kind: 'list', ordered: true, level: 1, runs: [{ text: 'Second item' }] },
    ])
  })

  it('resolves an external link markDef directly, and an internalLink markDef via getPostRef', async () => {
    const post = {
      body: [
        block('see our pricing', { marks: ['link1'], markDefs: [{ _key: 'link1', _type: 'link', href: 'https://example.com' }] }),
        block('see this post', { marks: ['link2'], markDefs: [{ _key: 'link2', _type: 'internalLink', reference: { _ref: 'post-us-other' } }] }),
      ],
    }
    const sanity = fakeSanity({ postRefs: { 'post-us-other': { region: 'us', slug: 'other' } } })
    const plan = await buildDocPlan(post, { sanity, siteOrigin: 'https://rytsensetech.com' })
    expect(plan.body[0].runs[0].link).toBe('https://example.com')
    expect(plan.body[1].runs[0].link).toBe('https://rytsensetech.com/us/blog/other/')
  })

  it('maps an uploaded image asset and an externalImage to the same {kind:"image"} shape', async () => {
    const post = {
      body: [
        { _type: 'image', _key: 'i1', asset: { _ref: 'image-xyz' }, alt: 'Alt one', caption: 'Cap one' },
        { _type: 'externalImage', _key: 'i2', url: 'https://cdn/ext.png', alt: 'Alt two' },
      ],
    }
    const sanity = fakeSanity({ assetUrls: { 'image-xyz': 'https://cdn.sanity.io/images/p/d/xyz.png' } })
    const plan = await buildDocPlan(post, { sanity, siteOrigin: 'https://rytsensetech.com' })
    expect(plan.body[0]).toEqual({ kind: 'image', url: 'https://cdn.sanity.io/images/p/d/xyz.png', alt: 'Alt one', caption: 'Cap one' })
    expect(plan.body[1]).toEqual({ kind: 'image', url: 'https://cdn/ext.png', alt: 'Alt two', caption: '' })
  })

  it('maps a cta block', async () => {
    const post = { body: [{ _type: 'cta', _key: 'c1', title: 'Heading', subtitle: 'Sub', buttonText: 'Go', buttonHref: '/contact/' }] }
    const plan = await buildDocPlan(post, { sanity: fakeSanity(), siteOrigin: 'https://rytsensetech.com' })
    expect(plan.body[0]).toEqual({ kind: 'cta', heading: 'Heading', description: 'Sub', buttonText: 'Go', url: '/contact/' })
  })

  it('maps a contentTable, including links/marks inside cells', async () => {
    const post = {
      body: [{
        _type: 'contentTable', _key: 't1', headers: ['Plan', 'Price'],
        rows: [{ _type: 'tableRow', _key: 'r1', cells: [
          { _type: 'tableCell', _key: 'c1', content: [block('Pro', { marks: ['strong'] })] },
          { _type: 'tableCell', _key: 'c2', content: [block('$10')] },
        ] }],
      }],
    }
    const plan = await buildDocPlan(post, { sanity: fakeSanity(), siteOrigin: 'https://rytsensetech.com' })
    // rows[rowIndex][cellIndex] is an array of paragraphs, each paragraph an array of runs —
    // matching what docWriter.mjs's writeTable() expects (and what toLinkableText's own cell
    // shape in the forward direction, src/convert/portableText.mjs, is the inverse of).
    expect(plan.body[0]).toEqual({
      kind: 'table', headers: ['Plan', 'Price'],
      rows: [[[[{ text: 'Pro', bold: true }]], [[{ text: '$10' }]]]],
    })
  })

  it('flags an unknown block type as unsupported, never silently dropping its text', async () => {
    const post = { body: [{ _type: 'tldr', _key: 'u1', title: 'TL;DR', body: 'Short version of the article.' }] }
    const plan = await buildDocPlan(post, { sanity: fakeSanity(), siteOrigin: 'https://rytsensetech.com' })
    expect(plan.unsupported).toEqual([{ type: 'tldr', key: 'u1' }])
    expect(plan.body[0].kind).toBe('paragraph')
    expect(plan.body[0].runs[0].text).toContain('UNSUPPORTED BLOCK: tldr')
    expect(plan.body[0].runs[0].text).toContain('TL;DR')
    expect(plan.body[0].runs[0].text).toContain('Short version of the article.')
  })
})

describe('buildDocPlan — FAQs and sidebar CTA', () => {
  it('maps inlineFaq to {question, answer: runs[][]}', async () => {
    const post = { body: [], inlineFaq: [{ _type: 'faqItem', _key: 'f1', question: 'How long?', answer: [block('Two weeks.')] }] }
    const plan = await buildDocPlan(post, { sanity: fakeSanity(), siteOrigin: 'https://rytsensetech.com' })
    expect(plan.faqs).toEqual([{ question: 'How long?', answer: [[{ text: 'Two weeks.' }]] }])
  })

  it('maps sidebarCta, omitting the optional description when absent', async () => {
    const post = { body: [], sidebarCta: { heading: 'Ready?', buttonText: 'Go', buttonHref: '/contact-us/' } }
    const plan = await buildDocPlan(post, { sanity: fakeSanity(), siteOrigin: 'https://rytsensetech.com' })
    expect(plan.sidebarCta).toEqual({ heading: 'Ready?', description: '', buttonText: 'Go', url: '/contact-us/' })
  })

  it('sidebarCta is null when the post has none', async () => {
    const post = { body: [] }
    const plan = await buildDocPlan(post, { sanity: fakeSanity(), siteOrigin: 'https://rytsensetech.com' })
    expect(plan.sidebarCta).toBeNull()
  })
})
