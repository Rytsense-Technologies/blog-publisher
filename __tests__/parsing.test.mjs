import { describe, it, expect } from 'vitest'
import { extractDocumentId } from '../src/google/docUrl.mjs'
import { extractElements } from '../src/parse/extract.mjs'
import { parseBlogDocument } from '../src/parse/blogDoc.mjs'
import { normalizeMeta, postUrl, slugify } from '../src/parse/meta.mjs'
import { validateDraft } from '../src/validate.mjs'
import { buildServiceAccountJwt, createDocsClient } from '../src/google/docsClient.mjs'
import crypto from 'node:crypto'
import { sampleBlogDoc, doc, para, h, li, img, table, bold, link, run, LISTS, INLINE } from './fixtures/docs.mjs'
import { format } from './fixtures/mocks.mjs'

const parse = (d) => parseBlogDocument(extractElements(d), format)
const ID = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abc'

describe('Google Docs URL parsing', () => {
  it('extracts the document ID from common link shapes', () => {
    expect(extractDocumentId(`https://docs.google.com/document/d/${ID}/edit`)).toBe(ID)
    expect(extractDocumentId(`https://docs.google.com/document/d/${ID}/edit?usp=sharing#heading=h.x`)).toBe(ID)
    expect(extractDocumentId(`https://docs.google.com/document/u/0/d/${ID}/`)).toBe(ID)
    expect(extractDocumentId(`  https://docs.google.com/document/d/${ID}  `)).toBe(ID)
  })
  it('rejects other hosts, schemes and malformed IDs', () => {
    for (const bad of ['', 'not a url', `http://docs.google.com/document/d/${ID}/edit`, `https://evil.com/document/d/${ID}/edit`,
      `https://docs.google.com.evil.com/document/d/${ID}`, 'https://docs.google.com/spreadsheets/d/abc/edit', 'https://docs.google.com/document/d/short/edit',
      `https://docs.google.com/document/d/${ID}%2F..%2Fx/edit`]) {
      expect(() => extractDocumentId(bad), bad).toThrow()
    }
  })
})

describe('Google Docs API client', () => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
  it('builds a verifiable RS256 service-account JWT', () => {
    const jwt = buildServiceAccountJwt({ clientEmail: 'bot@x.iam.gserviceaccount.com', privateKey }, 1000)
    const [h1, c] = jwt.split('.')
    expect(JSON.parse(Buffer.from(h1, 'base64url'))).toEqual({ alg: 'RS256', typ: 'JWT' })
    const claims = JSON.parse(Buffer.from(c, 'base64url'))
    expect(claims).toMatchObject({ iss: 'bot@x.iam.gserviceaccount.com', scope: 'https://www.googleapis.com/auth/documents https://www.googleapis.com/auth/drive.file', iat: 1000, exp: 4600 })
  })
  it('exchanges the JWT for a token, then fetches the document', async () => {
    const calls = []
    const fetchImpl = async (url, opts) => {
      calls.push(url)
      if (url.includes('oauth2')) return Response.json({ access_token: 'tok', expires_in: 3600 })
      expect(opts.headers.authorization).toBe('Bearer tok')
      return Response.json({ title: 'T', body: { content: [] } })
    }
    const c = createDocsClient({ clientEmail: 'bot@x', privateKey }, { fetchImpl })
    expect((await c.getDocument('abc')).title).toBe('T')
    await c.getDocument('abc')
    expect(calls.filter((u) => u.includes('oauth2'))).toHaveLength(1) // token cached
  })
  it('explains how to share the doc when Google returns 403', async () => {
    const fetchImpl = async (url) => (url.includes('oauth2') ? Response.json({ access_token: 't' }) : new Response('', { status: 403 }))
    const c = createDocsClient({ clientEmail: 'bot@x', privateKey }, { fetchImpl })
    await expect(c.getDocument('abc')).rejects.toThrow(/Share the Google Doc with bot@x/)
  })
  it('fails clearly when credentials are missing', async () => {
    await expect(createDocsClient({ clientEmail: '', privateKey: '' }).getDocument('x')).rejects.toThrow(/GOOGLE_SERVICE_ACCOUNT_EMAIL/)
  })
})

describe('content extraction', () => {
  const parts = parse(sampleBlogDoc())

  it('reads metadata lines and the title', () => {
    expect(parts.title).toBe('AI in Radiology Billing: A Practical Guide')
    expect(parts.meta).toMatchObject({ slug: 'ai-radiology-billing-guide', region: 'US', author: 'Ramkumar Pichandi', category: 'RCM' })
  })

  it('detects headings from paragraph styles', () => {
    const headings = parts.body.filter((n) => n.type === 'block' && n.style !== 'normal').map((n) => [n.style, n.runs.map((r) => r.text).join('').trim()])
    expect(headings).toEqual([['h2', 'Why denials happen'], ['h3', 'Step by step']])
  })

  it('keeps paragraph text with bold and italic runs', () => {
    const first = parts.body[0]
    expect(first.style).toBe('normal')
    expect(first.runs.find((r) => r.text === 'preventable denials').bold).toBe(true)
    expect(first.runs.find((r) => r.text === 'where AI helps').italic).toBe(true)
  })

  it('extracts hyperlinks and ignores the default link underline', () => {
    const p = parts.body.find((n) => n.type === 'block' && n.runs.some((r) => r.link))
    const l = p.runs.find((r) => r.link === 'https://www.cms.gov/rules')
    expect(l.text).toBe('CMS rules')
    expect(l.underline).toBe(false)
  })

  it('extracts bullet and numbered lists with nesting', () => {
    const items = parts.body.filter((n) => n.list).map((n) => [n.list.type, n.list.level])
    expect(items).toEqual([['bullet', 1], ['bullet', 1], ['bullet', 2], ['number', 1], ['number', 1]])
  })

  it('extracts embedded images with alt text, captions and Image: lines in order', () => {
    const imgs = parts.body.filter((n) => n.type === 'image')
    expect(imgs).toHaveLength(2)
    expect(imgs[0]).toMatchObject({ alt: 'Radiology workflow diagram', caption: 'The new workflow', source: { kind: 'embedded', contentUri: 'https://lh3.googleusercontent.com/abc123' } })
    expect(imgs[1]).toMatchObject({ alt: 'Denial rate chart', caption: '2025 data', source: { kind: 'url', url: 'https://images.example.com/chart.png' } })
    const order = parts.body.map((n) => n.type)
    expect(order.indexOf('image')).toBeGreaterThan(parts.body.findIndex((n) => n.style === 'h3'))
  })

  it('extracts tables with a header row', () => {
    const t = parts.body.find((n) => n.type === 'table')
    expect(t.headers).toEqual(['Metric', 'Before', 'After'])
    expect(t.rows[0][2][0][0]).toMatchObject({ text: '4%', bold: true })
  })

  it('extracts FAQs (heading questions and Q:/A: lines) out of the body', () => {
    expect(parts.faqs.map((f) => f.question)).toEqual(['Does AI replace coders?', 'How long does setup take?'])
    expect(parts.faqs[1].answer[0].map((r) => r.text).join('').trim()).toBe('About two weeks.')
    expect(parts.body.some((n) => n.type === 'block' && n.runs.some((r) => r.text.includes('Does AI replace')))).toBe(false)
  })

  it('reads metadata from a two-column table and the title from Heading 1', () => {
    const d = doc([h(1, 'Table Title Post'), table([['Slug', 'table-post'], ['Region', 'Global'], ['Author', 'A']]), h(2, 'Intro'), para('Body text')])
    const p = parse(d)
    expect(p.title).toBe('Table Title Post')
    expect(p.meta).toMatchObject({ slug: 'table-post', region: 'Global', author: 'A' })
    expect(p.body[0]).toMatchObject({ style: 'h2' })
  })

  it('reports unsupported content instead of dropping it', () => {
    const d = doc([para('Title: X'), para('Content'), { paragraph: { elements: [run('See'), { footnoteReference: { footnoteId: 'f' } }, run('\n')], paragraphStyle: { namedStyleType: 'NORMAL_TEXT' } } }])
    const p = parse(d)
    expect(p.errors.join(' ')).toMatch(/footnote/)
  })

  it('reports FAQ questions without answers', () => {
    const d = doc([para('Title: X'), para('Content'), para('Body'), h(2, 'FAQs'), h(3, 'Lonely question?')])
    expect(parse(d).errors.join(' ')).toMatch(/has no answer/)
  })

  it('flags embedded images without alt text', () => {
    const d = doc([para('Title: X'), para('Content'), img('kix.noalt')], { inlineObjects: INLINE, lists: LISTS })
    const p = parse(d)
    const n = normalizeMeta(p, format)
    expect(validateDraft(n.fields, p, format).errors.join(' ')).toMatch(/no alt text/)
  })
})

describe('metadata, slug and URL rules', () => {
  const metaOf = (overrides) => normalizeMeta(parse(sampleBlogDoc({ meta: overrides })), format)

  it('generates the correct global and US URLs', () => {
    expect(postUrl('https://rytsensetech.com', 'global', 'my-post')).toBe('https://rytsensetech.com/blog/my-post/')
    expect(postUrl('https://rytsensetech.com/', 'us', 'my-post')).toBe('https://rytsensetech.com/us/blog/my-post/')
  })

  it('generates the correct URL for each vertical region (HVAC, NEMT, Home Services)', () => {
    expect(postUrl('https://rytsensetech.com', 'hvac', 'my-post')).toBe('https://rytsensetech.com/hvac/blog/my-post/')
    expect(postUrl('https://rytsensetech.com', 'nemt', 'my-post')).toBe('https://rytsensetech.com/nemt/blog/my-post/')
    expect(postUrl('https://rytsensetech.com', 'home-services', 'my-post')).toBe('https://rytsensetech.com/home-services/blog/my-post/')
  })

  it('accepts the vertical region names from the Doc header (any case)', () => {
    expect(metaOf({ Region: 'HVAC' }).fields.region).toBe('hvac')
    expect(metaOf({ Region: 'nemt' }).fields.region).toBe('nemt')
    expect(metaOf({ Region: 'Home Services' }).fields.region).toBe('home-services')
  })

  it('accepts a slug given as a full post URL', () => {
    expect(metaOf({ Slug: 'https://rytsensetech.com/us/blog/ai-radiology-billing-guide/' }).fields.slug).toBe('ai-radiology-billing-guide')
  })

  it('rejects invalid slugs with a suggestion', () => {
    const r = metaOf({ Slug: 'AI Radiology_Billing!' })
    expect(r.errors[0]).toMatch(/not valid.*"ai-radiologybilling"/)
  })

  it('generates a slug from the title (same rules as the Studio) when none is given', () => {
    const r = metaOf({ Slug: undefined })
    expect(r.fields.slug).toBe(slugify('AI in Radiology Billing: A Practical Guide'))
    expect(r.warnings.join(' ')).toMatch(/generated/)
  })

  it('maps region and template aliases and refuses unknown values', () => {
    expect(metaOf({ Region: 'United States' }).fields.region).toBe('us')
    expect(metaOf({ Region: 'Global' }).fields.region).toBe('global')
    expect(metaOf({ Region: 'Europe' }).errors.join(' ')).toMatch(/not recognised/)
    expect(metaOf({ Region: undefined }).errors.join(' ')).toMatch(/Region is missing/)
    expect(metaOf({ Template: 'RCM v3' }).fields.templateVariant).toBe('rcm-v3')
    expect(metaOf({ Template: 'Fancy' }).errors.join(' ')).toMatch(/Template "Fancy"/)
  })

  it('validates required fields', () => {
    const p = parse(sampleBlogDoc({ meta: { 'SEO Title': undefined, Author: undefined, 'Banner Image URL': undefined } }))
    const n = normalizeMeta(p, format)
    const errs = validateDraft(n.fields, p, format).errors.join(' | ')
    expect(errs).toMatch(/SEO Title is missing/)
    expect(errs).toMatch(/Author is missing/)
    expect(errs).toMatch(/Banner Image URL is missing/)
  })

  it('a complete document has no errors', () => {
    const p = parse(sampleBlogDoc())
    const n = normalizeMeta(p, format)
    expect([...p.errors, ...n.errors, ...validateDraft(n.fields, p, format).errors]).toEqual([])
  })

  it('"Featured Image" is a recognised alias for Banner Image URL, even alongside the real label', () => {
    // Real-world report: a Doc had both "Banner Image URL:" and "Featured
    // Image:" (same URL) back to back. Both now map to bannerImageUrl, so the
    // duplicate is silently deduped (same value) with no warning or error.
    const url = 'https://res.cloudinary.com/dlg3i3ari/image/upload/v1791780007/Prior_Authorization_Workflows_bnpxrz.png'
    const d = doc([
      para('Title: X'), para('Slug: x'), para('Region: Global'),
      para('SEO Title: X | Rytsense'), para('SEO Description: A description that is long enough to pass validation checks for length.'),
      para('Author: Ramkumar Pichandi'), para('Category: RCM'),
      para(`Banner Image URL: ${url}`),
      para(`Featured Image: ${url}`),
      para('Banner Image Alt: Alt text'),
      para('Content'),
      para('Body paragraph.'),
    ])
    const p = parse(d)
    const n = normalizeMeta(p, format)
    expect(n.fields.bannerImage?.url).toBe(url)
    expect(n.warnings.join(' ')).not.toMatch(/appears twice/)
    expect(validateDraft(n.fields, p, format).errors.join(' ')).not.toMatch(/Banner Image URL is missing/)
  })

  it('"Featured Image" alone (no "Banner Image URL" line) still sets the banner image', () => {
    const p = parse(sampleBlogDoc({ meta: { 'Banner Image URL': undefined, 'Banner Image Alt': undefined, 'Featured Image': 'https://cdn.example.com/hero.png', 'Featured Image Alt': 'Hero shot' } }))
    const n = normalizeMeta(p, format)
    expect(n.fields.bannerImage).toEqual({ url: 'https://cdn.example.com/hero.png', alt: 'Hero shot' })
  })

  it('an unrecognised header line does not truncate metadata parsing when there is no Content marker', () => {
    // Root cause of the "Banner Image URL is missing" report: without a
    // "Content" marker, the header scanner used to stop at the FIRST
    // unrecognised "Label: value"-shaped line, silently dropping every real
    // metadata line after it. A single stray/mistyped field in the middle of
    // an otherwise well-formed header must not do that.
    const d = doc([
      para('Title: No Marker Doc'),
      para('Slug: no-marker-doc'),
      para('Region: Global'),
      para('Not A Real Label: some value'), // unrecognised — used to truncate parsing here
      para('SEO Title: No Marker Doc | Rytsense'),
      para('SEO Description: A description that is long enough to pass validation checks for length.'),
      para('Author: Ramkumar Pichandi'),
      para('Category: RCM'),
      para('Banner Image URL: https://cdn.example.com/banner.png'),
      para('Banner Image Alt: Banner'),
      para('This is the first real paragraph of the article body.'),
    ])
    const p = parse(d)
    const n = normalizeMeta(p, format)
    expect(n.fields.authorName).toBe('Ramkumar Pichandi')
    expect(n.fields.categoryName).toBe('RCM')
    expect(n.fields.bannerImage?.url).toBe('https://cdn.example.com/banner.png')
    expect(p.warnings.join(' ')).toMatch(/Header line ignored.*Not A Real Label/)
    // The real article body must still start where it should, not swallow the trailing header lines.
    expect(p.body[0].type).toBe('block')
    expect(p.body[0].runs[0].text).toContain('first real paragraph')
  })

  it('reads "Label: value" pairs joined by a manual line break (Shift+Enter) within one paragraph', () => {
    // Real-world report: "Banner Image Alt is missing" / "Showcase Image Alt
    // is missing" even though both lines were in the Doc. Root cause: Google
    // Docs represents a Shift+Enter line break WITHIN one paragraph as a
    // literal "\u000b" inside the run text — it is NOT a separate paragraph
    // element. The old matchMetaLine only looked at the first colon in the
    // whole paragraph's text, so "Banner Image URL: …\u000bBanner Image Alt:
    // …" was read as one field: bannerImageUrl's value became the URL PLUS
    // the literal "Banner Image Alt: …" text glued onto the end, and
    // bannerImageAlt was never set at all.
    const d = doc([
      para('Title: HVAC Blog'), para('Slug: hvac-blog'), para('Region: Global'),
      para('SEO Title: HVAC Blog | Rytsense'),
      para('SEO Description: A description that is long enough to pass validation checks for length.'),
      para('Author: Ramkumar Pichandi'), para('Category: RCM'),
      para('Banner Image URL: https://cdn.example.com/hvac-banner.png\u000bBanner Image Alt: AI-powered technology transforming HVAC service operations'),
      para('Showcase Image URL: https://cdn.example.com/hvac-showcase.png\u000bShowcase Image Alt: Artificial intelligence improving HVAC business efficiency'),
      para('Content'),
      para('Body paragraph.'),
    ])
    const p = parse(d)
    const n = normalizeMeta(p, format)
    expect(n.fields.bannerImage).toEqual({ url: 'https://cdn.example.com/hvac-banner.png', alt: 'AI-powered technology transforming HVAC service operations' })
    expect(n.fields.showcaseImage).toEqual({ url: 'https://cdn.example.com/hvac-showcase.png', alt: 'Artificial intelligence improving HVAC business efficiency' })
    const errs = validateDraft(n.fields, p, format).errors.join(' | ')
    expect(errs).not.toMatch(/Banner Image Alt is missing/)
    expect(errs).not.toMatch(/Showcase Image Alt is missing/)
  })

  it('preserves a hyperlink on its own line when a paragraph has multiple manual-line-break "Label: value" lines', () => {
    const d = doc([
      para('Title: X'), para('Slug: x'), para('Region: Global'),
      para('SEO Title: X | Rytsense'), para('SEO Description: A description that is long enough to pass validation checks for length.'),
      para('Author: Ramkumar Pichandi'), para('Category: RCM'),
      para([link('Banner Image URL: https://cdn.example.com/a.png', 'https://cdn.example.com/a.png'), '\u000bBanner Image Alt: Alt one']),
      para('Content'),
      para('Body.'),
    ])
    const p = parse(d)
    const n = normalizeMeta(p, format)
    expect(n.fields.bannerImage).toEqual({ url: 'https://cdn.example.com/a.png', alt: 'Alt one' })
  })

  it('treats link-only Image lines as the image URL', () => {
    const d = doc([para('Title: X'), para('Content'), para(['Image: ', link('chart', 'https://cdn.example.com/c.webp'), ' | Alt: Chart'])])
    expect(parse(d).body[0]).toMatchObject({ type: 'image', source: { url: 'https://cdn.example.com/c.webp' }, alt: 'Chart' })
  })

  it('uses bold questions ending in ? inside the FAQ section', () => {
    const d = doc([para('Title: X'), para('Content'), para('Body'), h(2, 'Frequently Asked Questions'), para([bold('Is it safe?')]), para('Yes.'), li('Point', 'kix.bullets')], { lists: LISTS })
    const f = parse(d).faqs
    expect(f).toHaveLength(1)
    expect(f[0].answer).toHaveLength(2)
    expect(f[0].answer[1][0].text).toBe('• ')
  })
})
