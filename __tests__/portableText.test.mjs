import { describe, it, expect } from 'vitest'
import { extractElements } from '../src/parse/extract.mjs'
import { parseBlogDocument } from '../src/parse/blogDoc.mjs'
import { normalizeMeta } from '../src/parse/meta.mjs'
import { classifyHref, collectHrefs, buildLinkMap, toPortableText, runsToSpans } from '../src/convert/portableText.mjs'
import { listImages } from '../src/images/imageProcessor.mjs'
import { buildPostDocument } from '../src/sanity/buildPost.mjs'
import { postDocumentId } from '../src/sanity/sanityGateway.mjs'
import { sampleBlogDoc } from './fixtures/docs.mjs'
import { format } from './fixtures/mocks.mjs'

async function convert() {
  const parts = parseBlogDocument(extractElements(sampleBlogDoc()), format)
  const { fields } = normalizeMeta(parts, format)
  const { map } = await buildLinkMap(collectHrefs(parts), format, async (region, slug) => (region === 'us' && slug === 'rcm-guide' ? 'post-us-rcm-guide' : null))
  const items = listImages(parts, fields)
  const images = new Map(items.filter((i) => i.role === 'body').map((i, n) => [i.node, n === 0 ? { kind: 'asset', assetId: 'image-abc-10x10-png' } : { kind: 'external', url: i.url, width: 800, height: 400 }]))
  return { parts, fields, ...toPortableText(parts, { linkMap: map, images }) }
}

const allKeys = (value, out = []) => {
  if (Array.isArray(value)) value.forEach((v) => allKeys(v, out))
  else if (value && typeof value === 'object') {
    if (value._key) out.push(value._key)
    Object.values(value).forEach((v) => allKeys(v, out))
  }
  return out
}

describe('Portable Text conversion (richBody)', () => {
  it('produces blocks, headings and lists in document order', async () => {
    const { body } = await convert()
    expect(body.map((b) => (b._type === 'block' ? b.listItem ? `${b.listItem}${b.level}` : b.style : b._type))).toEqual([
      'normal', 'h2', 'normal', 'bullet1', 'bullet1', 'bullet2', 'h3', 'number1', 'number1', 'image', 'externalImage', 'contentTable',
    ])
  })

  it('maps bold/italic to strong/em decorators and merges plain runs', async () => {
    const { body } = await convert()
    expect(body[0].children.map((c) => [c.text, c.marks])).toEqual([
      ['Radiology groups lose revenue to ', []], ['preventable denials', ['strong']], ['. This guide shows ', []], ['where AI helps', ['em']], ['.', []],
    ])
  })

  it('turns links to existing posts into internalLink references and others into link annotations', async () => {
    const { body } = await convert()
    const p = body[2]
    const internal = p.markDefs.find((d) => d._type === 'internalLink')
    const external = p.markDefs.find((d) => d._type === 'link')
    expect(internal.reference).toEqual({ _type: 'reference', _ref: 'post-us-rcm-guide' })
    expect(external).toMatchObject({ href: 'https://www.cms.gov/rules', noFollow: true, openInNewTab: true })
    expect(p.children.find((c) => c.text === 'RCM guide').marks).toEqual([internal._key])
  })

  it('emits image (Sanity asset) and externalImage blocks with alt and caption', async () => {
    const { body } = await convert()
    expect(body[9]).toMatchObject({ _type: 'image', asset: { _type: 'reference', _ref: 'image-abc-10x10-png' }, alt: 'Radiology workflow diagram', caption: 'The new workflow' })
    expect(body[10]).toMatchObject({ _type: 'externalImage', url: 'https://images.example.com/chart.png', alt: 'Denial rate chart', caption: '2025 data', width: 800, height: 400 })
  })

  it('builds contentTable rows with linkableText cells', async () => {
    const { body } = await convert()
    const t = body[11]
    expect(t.headers).toEqual(['Metric', 'Before', 'After'])
    expect(t.rows[0]._type).toBe('tableRow')
    expect(t.rows[0].cells[2]).toMatchObject({ _type: 'tableCell', content: [{ _type: 'block', style: 'normal', children: [{ text: '4%', marks: ['strong'] }] }] })
  })

  it('builds faqItem answers as linkableText', async () => {
    const { inlineFaq } = await convert()
    expect(inlineFaq[0]).toMatchObject({ _type: 'faqItem', question: 'Does AI replace coders?' })
    expect(inlineFaq[0].answer[0].children.map((c) => c.marks)).toEqual([[], ['strong'], []])
  })

  it('gives every block, span, markDef and item a unique _key', async () => {
    const { body, inlineFaq } = await convert()
    const keys = allKeys([body, inlineFaq])
    expect(keys.length).toBeGreaterThan(40)
    expect(new Set(keys).size).toBe(keys.length)
    keys.forEach((k) => expect(k).toMatch(/^[0-9a-f]{12}$/))
  })

  it('only uses block types and decorators that richBody/linkableText allow', async () => {
    const { body, inlineFaq } = await convert()
    const allowed = new Set(['block', 'image', 'externalImage', 'contentTable'])
    body.forEach((b) => expect(allowed.has(b._type)).toBe(true))
    const answerMarks = inlineFaq.flatMap((f) => f.answer.flatMap((b) => b.children.flatMap((c) => c.marks)))
    answerMarks.forEach((m) => expect(['strong', 'em']).toContain(m))
  })

  it('drops underline in linkableText with a warning rather than silently', () => {
    const dropped = []
    const { children } = runsToSpans([{ text: 'x', underline: true, bold: true }], { allowed: ['strong', 'em'], onDropped: (d) => dropped.push(...d) })
    expect(children[0].marks).toEqual(['strong'])
    expect(dropped).toEqual(['underline'])
  })

  it('classifies site links, post links, external and unsafe links', () => {
    expect(classifyHref('/contact-us/', format)).toEqual({ kind: 'site', href: 'https://rytsensetech.com/contact-us/' })
    expect(classifyHref('https://www.rytsensetech.com/blog/x-y/', format)).toMatchObject({ kind: 'post', region: 'global', slug: 'x-y' })
    expect(classifyHref('https://rytsensetech.com/blog/category/', format).kind).toBe('site')
    expect(classifyHref('https://example.com', format).kind).toBe('external')
    expect(classifyHref('javascript:alert(1)', format).kind).toBe('invalid')
  })

  it('rejects protocol-relative links (they would point a CTA button at another host)', () => {
    expect(classifyHref('//evil.example/x', format).kind).toBe('invalid')
    expect(classifyHref('/\\evil.example/x', format).kind).toBe('invalid')
    expect(classifyHref('/contact-us/', format).kind).toBe('site')
  })

  it('classifies post links for the vertical regions (HVAC, NEMT, Home Services)', () => {
    expect(classifyHref('https://rytsensetech.com/hvac/blog/x-y/', format)).toMatchObject({ kind: 'post', region: 'hvac', slug: 'x-y' })
    expect(classifyHref('https://rytsensetech.com/nemt/blog/x-y/', format)).toMatchObject({ kind: 'post', region: 'nemt', slug: 'x-y' })
    expect(classifyHref('https://rytsensetech.com/home-services/blog/x-y/', format)).toMatchObject({ kind: 'post', region: 'home-services', slug: 'x-y' })
  })

  it('builds the post document in the existing schema shape', async () => {
    const { fields, body, inlineFaq } = await convert()
    const doc = buildPostDocument({
      fields, authorId: 'author-ram', categoryId: 'cat-rcm', body, inlineFaq,
      images: { banner: { kind: 'external', url: fields.bannerImage.url }, showcase: { kind: 'asset', assetId: 'image-s-1x1-png' } },
      now: new Date('2026-11-15T00:00:00Z'),
    })
    expect(doc).toMatchObject({
      _id: 'post-us-ai-radiology-billing-guide', _type: 'post', region: 'us',
      slug: { _type: 'slug', current: 'ai-radiology-billing-guide' },
      author: { _type: 'reference', _ref: 'author-ram' }, primaryCategory: { _type: 'reference', _ref: 'cat-rcm' },
      seo: { _type: 'seoFields', seoTitle: fields.seoTitle, seoDescription: fields.seoDescription },
      bannerImage: { url: 'https://res.cloudinary.com/demo/image/upload/banner.png', alt: 'Radiologist reviewing a scan' },
      showcaseImage: { asset: { _type: 'image', asset: { _type: 'reference', _ref: 'image-s-1x1-png' } } },
      publishedAt: '2026-11-15T00:00:00.000Z', articleType: 'BlogPosting',
    })
    expect(doc.templateVariant).toBeUndefined() // Default = unset, like existing posts
    expect(doc.readingTimeMinutes).toBeGreaterThanOrEqual(1)
    expect(postDocumentId('global', 'a-b')).toBe('post-global-a-b')
    expect(postDocumentId('hvac', 'a-b')).toBe('post-hvac-a-b')
    expect(postDocumentId('nemt', 'a-b')).toBe('post-nemt-a-b')
    expect(postDocumentId('home-services', 'a-b')).toBe('post-home-services-a-b')
    expect(postDocumentId('mars', 'a-b')).toBe('post-global-a-b') // unknown region never guessed — falls back like before
  })
})
