import { describe, it, expect } from 'vitest'
import { extractElements } from '../src/parse/extract.mjs'
import { parseBlogDocument } from '../src/parse/blogDoc.mjs'
import { collectHrefs, buildLinkMap, toPortableText, classifyHref } from '../src/convert/portableText.mjs'
import { matchInlineCta, matchPresetCta, parseDetailedCtaBlock, parseSidebarCtaBlock } from '../src/parse/ctaMarkers.mjs'
import { buildPostDocument } from '../src/sanity/buildPost.mjs'
import { doc, para, h, li, link as rawLink } from './fixtures/docs.mjs'
import { format, setup, mockSiteRoutes } from './fixtures/mocks.mjs'

const parse = (content) => parseBlogDocument(extractElements(doc(content)), format)
const DOC_URL = 'https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit'

const HEADER = [
  para('Title: Scenario Post'),
  para('Slug: scenario-post'),
  para('Region: Global'),
  para('SEO Title: Scenario Post | Rytsense'),
  para('SEO Description: A description long enough to pass the 110-160 character SEO guidance check for these scenario tests, padded out.'),
  para('Author: Ramkumar Pichandi'),
  para('Category: RCM'),
  para('Banner Image URL: https://res.cloudinary.com/demo/image/upload/banner.png'),
  para('Banner Image Alt: A banner'),
  para('Content'),
]

describe('CTA markers — unit', () => {
  it('Scenario: blog with no CTA — body has zero cta nodes', () => {
    const parts = parse([...HEADER, h(2, 'Intro'), para('Just a normal paragraph with no markers at all.')])
    expect(parts.body.some((n) => n.type === 'cta')).toBe(false)
    expect(parts.errors).toEqual([])
  })

  it('Scenario: one CTA (Format A) in the middle — exact position preserved', () => {
    const parts = parse([
      ...HEADER,
      h(2, 'Section one'),
      para('First paragraph before the CTA.'),
      para('[CTA: Discover Rytsense AI Voice Agent | /ai-voice-agent/]'),
      para('Second paragraph after the CTA.'),
    ])
    const types = parts.body.map((n) => n.type)
    const ctaIndex = types.indexOf('cta')
    expect(ctaIndex).toBeGreaterThan(0)
    expect(parts.body[ctaIndex - 1].type).toBe('block')
    expect(parts.body[ctaIndex - 1].runs.map((r) => r.text).join('')).toContain('First paragraph')
    expect(parts.body[ctaIndex]).toMatchObject({ type: 'cta', heading: 'Discover Rytsense AI Voice Agent', buttonHref: '/ai-voice-agent/' })
    expect(parts.body[ctaIndex + 1].runs.map((r) => r.text).join('')).toContain('Second paragraph')
  })

  it('Scenario: three CTAs in different sections — Formats A, B, C all in one doc, order preserved', () => {
    const parts = parse([
      ...HEADER,
      h(2, 'Section one'),
      para('Lead-in paragraph.'),
      para('[CTA: Explore Rytsense | /ai-voice-agent/]'),
      h(2, 'Section two'),
      para('[CTA_START]'),
      para('HEADING: Ready to automate your HVAC operations?'),
      para('DESCRIPTION: Discover how Rytsense helps HVAC companies automate communication and dispatch.'),
      para('BUTTON: Explore Rytsense'),
      para('URL: /hvac/voice-ai-free-trial/'),
      para('STYLE: primary'),
      para('[CTA_END]'),
      h(2, 'Section three'),
      para('[CTA:CONTACT]'),
      para('Closing paragraph.'),
    ])
    const ctas = parts.body.filter((n) => n.type === 'cta')
    expect(ctas).toHaveLength(3)
    expect(ctas[0]).toMatchObject({ heading: 'Explore Rytsense', buttonHref: '/ai-voice-agent/' })
    expect(ctas[1]).toMatchObject({ heading: 'Ready to automate your HVAC operations?', subtitle: 'Discover how Rytsense helps HVAC companies automate communication and dispatch.', buttonText: 'Explore Rytsense', buttonHref: '/hvac/voice-ai-free-trial/' })
    expect(ctas[2]).toMatchObject({ heading: 'Ready to talk to us?', buttonHref: '/contact-us/' })
    expect(parts.errors).toEqual([])
    // Order: h2, p, cta, h2, cta, h2, cta, p — sections/paragraphs never move relative to each other.
    const shapes = parts.body.map((n) => (n.type === 'block' ? n.style : n.type))
    expect(shapes).toEqual(['h2', 'normal', 'cta', 'h2', 'cta', 'h2', 'cta', 'normal'])
  })

  it('Scenario: [CTA:DEMO:nemt] and [CTA:DEMO:hvac] resolve distinct library variants', () => {
    expect(matchPresetCta('[CTA:DEMO:nemt]', format.ctaLibrary)).toMatchObject({ buttonHref: '/nemt/book-a-demo/' })
    expect(matchPresetCta('[CTA:DEMO:hvac]', format.ctaLibrary)).toMatchObject({ buttonHref: '/hvac/voice-ai-free-trial/' })
  })

  it('Scenario: [CTA:PRODUCT:ai-voice-agent] builds a path from the template', () => {
    const r = matchPresetCta('[CTA:PRODUCT:ai-voice-agent]', format.ctaLibrary)
    expect(r).toMatchObject({ heading: 'Discover Rytsense ai-voice-agent', buttonHref: '/ai-voice-agent/' })
  })

  it('bare [CTA:DEMO] with no param is a clear, non-silent error', () => {
    const r = matchPresetCta('[CTA:DEMO]', format.ctaLibrary)
    expect(r.error).toMatch(/DEMO requires a target/)
  })

  it('Scenario: malformed CTA markers are reported, not silently dropped', () => {
    const parts = parse([...HEADER, h(2, 'Section'), para('[CTA: missing the pipe and url]')])
    expect(parts.errors.join(' ')).toMatch(/looks like a CTA marker but does not match/)
  })

  it('[CTA_START] with no matching [CTA_END] is reported, content still captured', () => {
    const parts = parse([
      ...HEADER,
      h(2, 'Section'),
      para('[CTA_START]'),
      para('HEADING: Orphaned block'),
      para('URL: /contact-us/'),
    ])
    expect(parts.errors.join(' ')).toMatch(/has no matching \[CTA_END\]/)
    const cta = parts.body.find((n) => n.type === 'cta')
    expect(cta).toMatchObject({ heading: 'Orphaned block', buttonHref: '/contact-us/' })
  })

  it('a [CTA_START] block missing HEADING/URL reports both, still produces a node', () => {
    const { node, errors } = parseDetailedCtaBlock(['DESCRIPTION: no heading or url here'])
    expect(errors).toEqual(expect.arrayContaining([expect.stringContaining('missing its required HEADING'), expect.stringContaining('missing its required URL')]))
    expect(node.subtitle).toBe('no heading or url here')
  })

  it('an unrecognised field inside a CTA block is a warning, not silently dropped', () => {
    const { warnings } = parseDetailedCtaBlock(['HEADING: X', 'URL: /contact-us/', 'RANDOM: not a real field'])
    expect(warnings.join(' ')).toMatch(/not a recognised field/)
  })
})

describe('Sidebar CTA markers — unit', () => {
  it('1. Valid Sidebar CTA parsing', () => {
    const parts = parse([
      ...HEADER,
      h(2, 'Section one'),
      para('[SIDEBAR_CTA_START]'),
      para('HEADING: Ready to Build Your First Logistics AI Solution?'),
      para("DESCRIPTION: Let's discuss how AI can improve your logistics operations."),
      para('BUTTON: Discuss Your AI Project'),
      para('URL: /contact-us/'),
      para('STYLE: primary'),
      para('[SIDEBAR_CTA_END]'),
      para('A normal paragraph after it.'),
    ])
    expect(parts.errors).toEqual([])
    expect(parts.sidebarCta).toMatchObject({
      heading: 'Ready to Build Your First Logistics AI Solution?',
      subtext: "Let's discuss how AI can improve your logistics operations.",
      buttonText: 'Discuss Your AI Project',
      buttonHref: '/contact-us/',
    })
  })

  it('2. Missing required heading is reported', () => {
    const { errors } = parseSidebarCtaBlock(['BUTTON: Discuss Your AI Project', 'URL: /contact-us/'])
    expect(errors.join(' ')).toMatch(/missing its required HEADING/)
  })

  it('3. Missing required button label is reported', () => {
    const { errors } = parseSidebarCtaBlock(['HEADING: Ready to talk?', 'URL: /contact-us/'])
    expect(errors.join(' ')).toMatch(/missing its required BUTTON/)
  })

  it('4. Missing required URL is reported', () => {
    const { errors } = parseSidebarCtaBlock(['HEADING: Ready to talk?', 'BUTTON: Discuss Your AI Project'])
    expect(errors.join(' ')).toMatch(/missing its required URL/)
  })

  it('5. DESCRIPTION is optional — omitting it produces no error and an empty subtext', () => {
    const { node, errors } = parseSidebarCtaBlock(['HEADING: Ready to talk?', 'BUTTON: Discuss Your AI Project', 'URL: /contact-us/'])
    expect(errors).toEqual([])
    expect(node.subtext).toBe('')
  })

  it('6. STYLE is optional — omitting it produces no error; a given STYLE is accepted without a warning', () => {
    const noStyle = parseSidebarCtaBlock(['HEADING: Ready to talk?', 'BUTTON: Discuss Your AI Project', 'URL: /contact-us/'])
    expect(noStyle.errors).toEqual([])
    expect(noStyle.warnings).toEqual([])
    const withStyle = parseSidebarCtaBlock(['HEADING: Ready to talk?', 'BUTTON: Discuss Your AI Project', 'URL: /contact-us/', 'STYLE: primary'])
    expect(withStyle.errors).toEqual([])
    expect(withStyle.warnings).toEqual([])
  })

  it('7. Multiple existing content CTAs alongside one Sidebar CTA — both systems work independently', () => {
    const parts = parse([
      ...HEADER,
      h(2, 'Section one'),
      para('[CTA: Explore Rytsense | /ai-voice-agent/]'),
      para('[SIDEBAR_CTA_START]'),
      para('HEADING: Ready to talk?'),
      para('BUTTON: Discuss Your AI Project'),
      para('URL: /contact-us/'),
      para('[SIDEBAR_CTA_END]'),
      h(2, 'Section two'),
      para('[CTA_START]'),
      para('HEADING: Ready to automate your HVAC operations?'),
      para('BUTTON: Explore Rytsense'),
      para('URL: /hvac/voice-ai-free-trial/'),
      para('[CTA_END]'),
    ])
    expect(parts.errors).toEqual([])
    const contentCtas = parts.body.filter((n) => n.type === 'cta')
    expect(contentCtas).toHaveLength(2)
    expect(parts.sidebarCta).toMatchObject({ heading: 'Ready to talk?', buttonHref: '/contact-us/' })
  })

  it('8. Sidebar CTA markers do not appear in blog body content', () => {
    const parts = parse([
      ...HEADER,
      h(2, 'Section one'),
      para('[SIDEBAR_CTA_START]'),
      para('HEADING: Ready to talk?'),
      para('BUTTON: Discuss Your AI Project'),
      para('URL: /contact-us/'),
      para('[SIDEBAR_CTA_END]'),
      para('A normal paragraph after it.'),
    ])
    const bodyText = parts.body.filter((n) => n.type === 'block').map((n) => n.runs.map((r) => r.text).join('')).join(' ')
    expect(bodyText).not.toMatch(/SIDEBAR_CTA/)
    expect(bodyText).not.toMatch(/Ready to talk\?/)
    expect(bodyText).not.toMatch(/Discuss Your AI Project/)
    expect(parts.body.some((n) => n.type === 'sidebarCta')).toBe(false)
  })

  it('a malformed Sidebar CTA marker is reported, not silently dropped', () => {
    const parts = parse([...HEADER, h(2, 'Section'), para('[SIDEBAR_CTA_STYLE_TYPO]')])
    expect(parts.errors.join(' ')).toMatch(/looks like a Sidebar CTA marker but does not match/)
  })

  it('[SIDEBAR_CTA_START] with no matching [SIDEBAR_CTA_END] is reported', () => {
    const parts = parse([
      ...HEADER,
      h(2, 'Section'),
      para('[SIDEBAR_CTA_START]'),
      para('HEADING: Orphaned'),
      para('BUTTON: Go'),
      para('URL: /contact-us/'),
    ])
    expect(parts.errors.join(' ')).toMatch(/has no matching \[SIDEBAR_CTA_END\]/)
  })

  it('an unrecognised field inside a Sidebar CTA block is a warning, not silently dropped', () => {
    const { warnings } = parseSidebarCtaBlock(['HEADING: X', 'BUTTON: Go', 'URL: /contact-us/', 'RANDOM: not a real field'])
    expect(warnings.join(' ')).toMatch(/not a recognised field/)
  })

  it('a second Sidebar CTA block in one document is ignored with a warning; only the first is used', () => {
    const parts = parse([
      ...HEADER,
      h(2, 'Section'),
      para('[SIDEBAR_CTA_START]'),
      para('HEADING: First'),
      para('BUTTON: Go'),
      para('URL: /contact-us/'),
      para('[SIDEBAR_CTA_END]'),
      para('[SIDEBAR_CTA_START]'),
      para('HEADING: Second'),
      para('BUTTON: Go'),
      para('URL: /ai-voice-agent/'),
      para('[SIDEBAR_CTA_END]'),
    ])
    expect(parts.sidebarCta).toMatchObject({ heading: 'First' })
    expect(parts.warnings.join(' ')).toMatch(/second \[SIDEBAR_CTA_START\]/)
  })

  it('9. Sanity payload mapping — buildPostDocument maps the parsed Sidebar CTA onto post.sidebarCta, without the un-schema-ed STYLE field', () => {
    const doc = buildPostDocument({
      fields: { region: 'global', slug: 'sidebar-cta-post', title: 'T', excerpt: '', bannerImage: {}, showcaseImage: {} },
      authorId: 'author-1',
      categoryId: 'cat-1',
      body: [],
      inlineFaq: [],
      images: {},
      sidebarCta: { heading: 'Ready to talk?', subtext: 'A short blurb.', buttonText: 'Discuss Your AI Project', buttonHref: '/contact-us/', style: 'primary' },
    })
    expect(doc.sidebarCta).toEqual({ heading: 'Ready to talk?', subtext: 'A short blurb.', buttonText: 'Discuss Your AI Project', buttonHref: '/contact-us/' })
  })

  it('10. Backward compatibility — no Sidebar CTA in the Doc means no sidebarCta field at all (sitewide default applies)', () => {
    const doc = buildPostDocument({
      fields: { region: 'global', slug: 'no-sidebar-cta-post', title: 'T', excerpt: '', bannerImage: {}, showcaseImage: {} },
      authorId: 'author-1',
      categoryId: 'cat-1',
      body: [],
      inlineFaq: [],
      images: {},
      sidebarCta: null,
    })
    expect(doc.sidebarCta).toBeUndefined()
  })
})

describe('CTA / Sidebar CTA blocks merged into one paragraph via Shift+Enter — unit', () => {
  // A content-generation script that inserts a whole multi-line block with
  // one insertText() call produces manual line breaks (the same "\u000b"
  // artifact already fixed for header metadata), not new paragraphs, so the
  // entire [CTA_START]…[CTA_END] / [SIDEBAR_CTA_START]…[SIDEBAR_CTA_END]
  // block can land inside a SINGLE Google Docs paragraph element instead of
  // one paragraph per line. The parser must still recognise and correctly
  // extract it — not report it as a malformed marker, and never let the raw
  // marker/field text leak into the published body.

  it('a [CTA_START]…[CTA_END] block merged into one paragraph is still parsed correctly', () => {
    const merged = '[CTA_START]\u000bHEADING: Never Miss Another HVAC Customer Call\u000bDESCRIPTION: Automate inbound customer calls, qualify service requests and improve customer response times with Rytsense AI Voice Agent.\u000bBUTTON: Explore AI Voice Agent\u000bURL: /products/ai-voice-agent/\u000bSTYLE: primary\u000b[CTA_END]'
    const parts = parse([...HEADER, h(2, 'Section'), para(merged), para('Paragraph right after it.')])
    expect(parts.errors).toEqual([])
    const cta = parts.body.find((n) => n.type === 'cta')
    expect(cta).toMatchObject({
      heading: 'Never Miss Another HVAC Customer Call',
      subtitle: 'Automate inbound customer calls, qualify service requests and improve customer response times with Rytsense AI Voice Agent.',
      buttonText: 'Explore AI Voice Agent',
      buttonHref: '/products/ai-voice-agent/',
    })
    // The raw marker/field text must not leak into any body block as plain text.
    const bodyText = parts.body.filter((n) => n.type === 'block').map((n) => n.runs.map((r) => r.text).join('')).join(' ')
    expect(bodyText).not.toMatch(/CTA_START|HEADING:|DESCRIPTION:|BUTTON:|URL:|STYLE:/)
    expect(parts.body.some((n) => n.type === 'block' && n.runs.map((r) => r.text).join('').includes('Paragraph right after it'))).toBe(true)
  })

  it('a [CTA_START]…[CTA_END] block split across SOME merged and SOME separate paragraph lines is still parsed correctly', () => {
    const parts = parse([
      ...HEADER,
      h(2, 'Section'),
      para('[CTA_START]\u000bHEADING: Ready to automate your HVAC operations?\u000bDESCRIPTION: Discover how Rytsense helps HVAC companies automate dispatch.'),
      para('BUTTON: Explore Rytsense'),
      para('URL: /hvac/voice-ai-free-trial/\u000b[CTA_END]'),
    ])
    expect(parts.errors).toEqual([])
    const cta = parts.body.find((n) => n.type === 'cta')
    expect(cta).toMatchObject({ heading: 'Ready to automate your HVAC operations?', subtitle: 'Discover how Rytsense helps HVAC companies automate dispatch.', buttonText: 'Explore Rytsense', buttonHref: '/hvac/voice-ai-free-trial/' })
  })

  it('a [SIDEBAR_CTA_START]…[SIDEBAR_CTA_END] block merged into one paragraph is still parsed correctly, and never appears in the body', () => {
    const merged = "[SIDEBAR_CTA_START]\u000bHEADING: Ready to Build Your First HVAC AI Solution?\u000bDESCRIPTION: Discover how AI can streamline your HVAC business operations.\u000bBUTTON: Discuss Your AI Project\u000bURL: /contact-us/\u000bSTYLE: primary\u000b[SIDEBAR_CTA_END]"
    const parts = parse([...HEADER, h(2, 'Section'), para(merged), para('A normal paragraph after it.')])
    expect(parts.errors).toEqual([])
    expect(parts.sidebarCta).toMatchObject({
      heading: 'Ready to Build Your First HVAC AI Solution?',
      subtext: 'Discover how AI can streamline your HVAC business operations.',
      buttonText: 'Discuss Your AI Project',
      buttonHref: '/contact-us/',
    })
    const bodyText = parts.body.filter((n) => n.type === 'block').map((n) => n.runs.map((r) => r.text).join('')).join(' ')
    expect(bodyText).not.toMatch(/SIDEBAR_CTA|HEADING:|DESCRIPTION:|BUTTON:|URL:|STYLE:/)
    expect(parts.body.some((n) => n.type === 'sidebarCta')).toBe(false)
  })

  it('existing product CTA markers ([CTA:PRODUCT:...]) still work after the merged-paragraph fix', () => {
    const parts = parse([...HEADER, h(2, 'Section'), para('[CTA:PRODUCT:ai-voice-agent]')])
    const cta = parts.body.find((n) => n.type === 'cta')
    expect(cta).toMatchObject({ heading: 'Discover Rytsense ai-voice-agent', buttonHref: '/ai-voice-agent/' })
  })

  it('a blog with no CTA, no Sidebar CTA and no link-instruction text continues to import cleanly', () => {
    const parts = parse([...HEADER, h(2, 'Intro'), para('Just a normal paragraph with no markers at all.')])
    expect(parts.errors).toEqual([])
    expect(parts.body.some((n) => n.type === 'cta')).toBe(false)
    expect(parts.sidebarCta).toBeNull()
  })
})

describe('Real-document regressions found via a live HVAC Google Doc — unit', () => {
  // These reproduce two bugs found only by running the parser against a real,
  // non-fixture Google Doc (not covered by any test above, since every other
  // test's fixture always includes a "Content" marker and keeps CTA/Sidebar
  // CTA blocks outside the FAQ section).

  it('a CTA/Sidebar-CTA block\'s own "URL:" field does not get mistaken for a late "Slug" metadata line when the Doc has no "Content" marker', () => {
    // "URL" is a recognised alias for the Slug metadata field (a full post
    // URL is accepted in place of a slug) — so without a stop condition, a
    // CTA block's "URL:" field anywhere in the article (here, deliberately
    // near the end, mirroring the real HVAC Doc) gets picked up by the
    // no-"Content"-marker fallback boundary scan as if it were late
    // metadata, pushing the header/body boundary past the whole article and
    // discarding it as "ignored header text".
    const noContentMarkerHeader = [
      para('Title: No Content Marker Post'),
      para('Slug: no-content-marker-post'),
      para('Region: Global'),
      para('SEO Title: No Content Marker Post | Rytsense'),
      para('SEO Description: A description long enough to pass the 110-160 character SEO guidance check for these scenario tests, padded out nicely.'),
      para('Author: Ramkumar Pichandi'),
      para('Category: RCM'),
      para('Banner Image URL: https://res.cloudinary.com/demo/image/upload/banner.png'),
      para('Banner Image Alt: A banner'),
      // Deliberately NO "Content" line.
    ]
    const parts = parse([
      ...noContentMarkerHeader,
      h(2, 'Introduction'),
      para('This is the real first paragraph of the article body.'),
      h(2, 'A section with a CTA'),
      para('Some real content before the CTA.'),
      para('[CTA_START]'),
      para('HEADING: Discover more'),
      para('BUTTON: Learn More'),
      para('URL: /ai-voice-agent/'),
      para('[CTA_END]'),
      para('Some real content after the CTA, near the end of the article.'),
    ])
    expect(parts.errors).toEqual([])
    expect(parts.warnings).toEqual([])
    const bodyText = parts.body.filter((n) => n.type === 'block').map((n) => n.runs.map((r) => r.text).join('')).join(' | ')
    expect(bodyText).toContain('This is the real first paragraph of the article body.')
    expect(bodyText).toContain('Some real content before the CTA.')
    expect(bodyText).toContain('Some real content after the CTA, near the end of the article.')
    expect(parts.body.some((n) => n.type === 'cta' && n.buttonHref === '/ai-voice-agent/')).toBe(true)
  })

  it('a Sidebar CTA block whose START marker is merged (Shift+Enter) onto the tail of the LAST FAQ answer is still recognised, and the real answer text is preserved exactly', () => {
    const parts = parse([
      ...HEADER,
      h(2, 'Frequently Asked Questions'),
      h(3, 'First question?'),
      para('First answer.'),
      h(3, 'Second question?'),
      // The real answer sentence and the marker are ONE Google Docs
      // paragraph (two manual line breaks, then the marker) — exactly the
      // shape produced by the real HVAC Doc.
      para('A practical starting point is automating the most repetitive task first.\u000b\u000b[SIDEBAR_CTA_START]'),
      para('HEADING: Ready to Build Your First HVAC AI Solution?'),
      para('DESCRIPTION: Discover how AI can streamline your HVAC business operations.'),
      para('BUTTON: Discuss Your AI Project'),
      para('URL: /contact-us/'),
      para('STYLE: primary'),
      para('[SIDEBAR_CTA_END]'),
      h(2, 'END OF BLOG'),
    ])
    expect(parts.errors).toEqual([])
    expect(parts.sidebarCta).toMatchObject({
      heading: 'Ready to Build Your First HVAC AI Solution?',
      subtext: 'Discover how AI can streamline your HVAC business operations.',
      buttonText: 'Discuss Your AI Project',
      buttonHref: '/contact-us/',
    })
    expect(parts.faqs).toHaveLength(2)
    const secondAnswer = parts.faqs[1].answer.map((runs) => runs.map((r) => r.text).join('')).join(' ')
    expect(secondAnswer).toBe('A practical starting point is automating the most repetitive task first.')
    expect(secondAnswer).not.toMatch(/SIDEBAR_CTA|HEADING:/)
  })
})

describe('Link-instruction text is flagged, never published as plain text or auto-converted — unit', () => {
  it('"Internal Link: / - Anchor Text: … / - URL: …" as three bullet paragraphs is flagged, not shown in the body', () => {
    const parts = parse([
      ...HEADER,
      h(2, 'Section'),
      para('Business owners looking to improve their operations can explore our platform.'),
      para('Internal Link:'),
      li('Anchor Text: AI-powered HVAC dispatch system', 'kix.bullets'),
      li('URL: https://rytsensetech.com/hvac/ai-dispatch-technician-management/', 'kix.bullets'),
      para('A paragraph after the instruction block.'),
    ])
    expect(parts.errors.join(' ')).toMatch(/link-instruction text instead of a real hyperlink/)
    expect(parts.errors.join(' ')).toMatch(/AI-powered HVAC dispatch system/)
    expect(parts.errors.join(' ')).toMatch(/hvac\/ai-dispatch-technician-management/)
    const bodyText = parts.body.filter((n) => n.type === 'block').map((n) => n.runs.map((r) => r.text).join('')).join(' | ')
    expect(bodyText).not.toMatch(/Internal Link:|Anchor Text:|URL:/)
    expect(bodyText).toContain('A paragraph after the instruction block.')
  })

  it('a bare "Anchor Text: … / URL: …" pair with no "Internal Link:" header is also flagged', () => {
    const parts = parse([
      ...HEADER,
      h(2, 'Section'),
      para('Anchor Text: AI-powered HVAC dispatch system'),
      para('URL: https://rytsensetech.com/hvac/ai-dispatch-technician-management/'),
    ])
    expect(parts.errors.join(' ')).toMatch(/link-instruction text instead of a real hyperlink/)
  })

  it('the whole instruction block merged into one paragraph via Shift+Enter is also flagged', () => {
    const parts = parse([
      ...HEADER,
      h(2, 'Section'),
      para('Internal Link:\u000bAnchor Text: AI-powered HVAC dispatch system\u000bURL: https://rytsensetech.com/hvac/ai-dispatch-technician-management/'),
    ])
    expect(parts.errors.join(' ')).toMatch(/link-instruction text instead of a real hyperlink/)
  })

  it('it is never auto-converted into a clickable link — no markDef is produced for it', async () => {
    const routes = mockSiteRoutes()
    const parts = parse([
      ...HEADER,
      h(2, 'Section'),
      para('Internal Link:'),
      li('Anchor Text: AI-powered HVAC dispatch system', 'kix.bullets'),
      li('URL: https://rytsensetech.com/hvac/ai-dispatch-technician-management/', 'kix.bullets'),
    ])
    const { map } = await buildLinkMap(collectHrefs(parts), format, null, routes)
    const pt = toPortableText(parts, { linkMap: map })
    expect(pt.body.every((b) => b._type !== 'block' || b.markDefs.length === 0)).toBe(true)
  })

  it('a real Ctrl+K hyperlink on the actual anchor text (not an instruction line) is unaffected', async () => {
    const routes = mockSiteRoutes()
    const parts = parse([
      ...HEADER,
      para(['Business owners can explore our ', rawLink('AI-powered HVAC dispatch system', 'https://rytsensetech.com/hvac/ai-dispatch-technician-management/'), '.']),
    ])
    expect(parts.errors).toEqual([])
    const { map } = await buildLinkMap(collectHrefs(parts), format, null, routes)
    const pt = toPortableText(parts, { linkMap: map })
    const block = pt.body.find((b) => b._type === 'block' && b.children.some((c) => c.text === 'AI-powered HVAC dispatch system'))
    const span = block.children.find((c) => c.text === 'AI-powered HVAC dispatch system')
    const def = block.markDefs.find((d) => d._key === span.marks[0])
    expect(def).toMatchObject({ _type: 'link', href: 'https://rytsensetech.com/hvac/ai-dispatch-technician-management/' })
  })

  it('mentioning "Internal Link:" alone, with nothing following it, is not treated as an instruction block (no false positive)', () => {
    const parts = parse([...HEADER, h(2, 'Section'), para('Internal Link:'), para('Just a normal paragraph.')])
    expect(parts.errors).toEqual([])
  })
})

describe('Manually inserted Google Docs hyperlinks — unit', () => {
  // Internal linking is entirely manual: the author selects text in Google
  // Docs and uses Insert > Link. Nothing is auto-generated, auto-suggested,
  // or auto-inserted. These tests go through the real extract → parse →
  // buildLinkMap → toPortableText pipeline so they prove the exact anchor
  // text and destination the author chose survive untouched end to end.
  const routes = mockSiteRoutes()

  it('Scenario: manually linked text is preserved as a real link', async () => {
    const parts = parse([...HEADER, para(['See our ', rawLink('AI Voice Agent', 'https://rytsensetech.com/ai-voice-agent/'), ' page.'])])
    const { map } = await buildLinkMap(collectHrefs(parts), format, null, routes)
    const pt = toPortableText(parts, { linkMap: map })
    const block = pt.body.find((b) => b._type === 'block' && b.children.some((c) => c.text === 'AI Voice Agent'))
    const span = block.children.find((c) => c.text === 'AI Voice Agent')
    const def = block.markDefs.find((d) => d._key === span.marks[0])
    expect(def).toMatchObject({ _type: 'link', href: 'https://rytsensetech.com/ai-voice-agent/' })
  })

  it('Scenario: multiple manually inserted links in one paragraph are both preserved', async () => {
    const parts = parse([
      ...HEADER,
      para(['Learn more about our ', rawLink('AI Voice Agent', 'https://rytsensetech.com/ai-voice-agent/'), ' and our ', rawLink('HVAC trial', 'https://rytsensetech.com/hvac/voice-ai-free-trial/'), '.']),
    ])
    const { map } = await buildLinkMap(collectHrefs(parts), format, null, routes)
    const pt = toPortableText(parts, { linkMap: map })
    const block = pt.body.find((b) => b._type === 'block' && b.children.some((c) => c.text === 'AI Voice Agent'))
    expect(block.children.map((c) => c.text).join('')).toBe('Learn more about our AI Voice Agent and our HVAC trial.')
    const hrefs = block.markDefs.map((d) => d.href).sort()
    expect(hrefs).toEqual(['https://rytsensetech.com/ai-voice-agent/', 'https://rytsensetech.com/hvac/voice-ai-free-trial/'])
  })

  it('Scenario: a manual link to another Rytsense blog post becomes an internalLink reference', async () => {
    const t = setup({ docJson: null, siteRoutes: routes })
    t.sanity.docs.push({ _id: 'post-global-rcm-guide', _type: 'post', region: 'global', slug: { current: 'rcm-guide' }, title: 'RCM Guide' })
    const parts = parse([...HEADER, para(['Read our ', rawLink('RCM guide', 'https://rytsensetech.com/blog/rcm-guide/'), ' for details.'])])
    const { map } = await buildLinkMap(collectHrefs(parts), format, t.sanity.findPostId, routes)
    const pt = toPortableText(parts, { linkMap: map })
    const block = pt.body.find((b) => b._type === 'block' && b.children.some((c) => c.text === 'RCM guide'))
    const span = block.children.find((c) => c.text === 'RCM guide')
    const def = block.markDefs.find((d) => d._key === span.marks[0])
    expect(def).toMatchObject({ _type: 'internalLink', reference: { _ref: 'post-global-rcm-guide' } })
  })

  it('Scenario: a manual external link is preserved with nofollow/new-tab, unmodified href and anchor text', async () => {
    const parts = parse([...HEADER, para(['See the ', rawLink('CMS rules', 'https://www.cms.gov/rules'), ' for context.'])])
    const { map } = await buildLinkMap(collectHrefs(parts), format, null, routes)
    const pt = toPortableText(parts, { linkMap: map })
    const block = pt.body.find((b) => b._type === 'block' && b.children.some((c) => c.text === 'CMS rules'))
    const span = block.children.find((c) => c.text === 'CMS rules')
    const def = block.markDefs.find((d) => d._key === span.marks[0])
    expect(def).toMatchObject({ _type: 'link', href: 'https://www.cms.gov/rules', noFollow: true, openInNewTab: true })
  })

  it('Scenario: plain text with no hyperlink stays plain text — nothing is generated for it', async () => {
    const parts = parse([...HEADER, para('Our AI Voice Agent product is great, with no link on it at all.')])
    const { map } = await buildLinkMap(collectHrefs(parts), format, null, routes)
    const pt = toPortableText(parts, { linkMap: map })
    const block = pt.body.find((b) => b._type === 'block' && b.children.some((c) => c.text.includes('AI Voice Agent product')))
    expect(block.markDefs).toEqual([])
    expect(block.children.every((c) => c.marks.length === 0)).toBe(true)
  })

  it('Scenario: a link spanning bold/italic text keeps both the link and the formatting', async () => {
    const parts = parse([
      ...HEADER,
      para(['Check out our ', { textRun: { content: 'AI Voice Agent', textStyle: { bold: true, link: { url: 'https://rytsensetech.com/ai-voice-agent/' } } } }, ' today.']),
    ])
    const { map } = await buildLinkMap(collectHrefs(parts), format, null, routes)
    const pt = toPortableText(parts, { linkMap: map })
    const block = pt.body.find((b) => b._type === 'block' && b.children.some((c) => c.text === 'AI Voice Agent'))
    const span = block.children.find((c) => c.text === 'AI Voice Agent')
    expect(span.marks).toEqual(expect.arrayContaining(['strong']))
    const def = block.markDefs.find((d) => d._key === span.marks.find((m) => m !== 'strong'))
    expect(def).toMatchObject({ _type: 'link', href: 'https://rytsensetech.com/ai-voice-agent/' })
  })

  it('does not generate a link for text that merely mentions a product name', async () => {
    const parts = parse([...HEADER, para('Our AI Voice Agent product is great, no link here.')])
    const { map } = await buildLinkMap(collectHrefs(parts), format, null, routes)
    const pt = toPortableText(parts, { linkMap: map })
    expect(pt.body.every((b) => b._type !== 'block' || b.markDefs.length === 0)).toBe(true)
  })
})

describe('Destination validation against real site routes', () => {
  const routes = mockSiteRoutes()

  it('Scenario: invalid CTA destination is reported as a broken link', () => {
    const c = classifyHref('/this-page-does-not-exist/', format, routes)
    expect(c).toMatchObject({ kind: 'site', exists: false })
  })

  it('a destination that is a real route passes', () => {
    const c = classifyHref('/ai-voice-agent/', format, routes)
    expect(c).toMatchObject({ kind: 'site', exists: true })
  })

  it('buildLinkMap surfaces an error for a non-existent CTA/internal-link destination when siteRoutes is given', async () => {
    const { errors } = await buildLinkMap(['/nowhere-real/'], format, null, routes)
    expect(errors.join(' ')).toMatch(/does not match any known page/)
  })

  it('without siteRoutes, destination existence is simply not checked (unchanged default behaviour)', async () => {
    const { errors } = await buildLinkMap(['/nowhere-real/'], format, null, null)
    expect(errors).toEqual([])
  })

  it('collectHrefs includes CTA buttonHref values', () => {
    const parts = { body: [{ type: 'cta', heading: 'X', buttonHref: '/ai-voice-agent/' }], faqs: [] }
    expect(collectHrefs(parts)).toEqual(['/ai-voice-agent/'])
  })
})

describe('End-to-end pipeline — CTA + links together', () => {
  it('Scenario: existing legacy document (no CTA/link markers) still imports cleanly', async () => {
    const { sampleBlogDoc } = await import('./fixtures/docs.mjs')
    const t = setup({ docJson: sampleBlogDoc(), siteRoutes: mockSiteRoutes() })
    const job = await t.pipeline.importDoc(DOC_URL, 'ram')
    expect(job.status).toBe('ready')
    expect(job.errors).toEqual([])
    expect(job.preview.ctaCount).toBe(0)
  })

  it('imports a document with CTAs + a manually inserted hyperlink end to end, preview shows both, publish succeeds', async () => {
    const docJson = doc([
      ...HEADER,
      h(2, 'Section one'),
      para(['Check out our ', rawLink('AI Voice Agent', 'https://rytsensetech.com/ai-voice-agent/'), ' today.']),
      para('[CTA: Discover Rytsense AI Voice Agent | /ai-voice-agent/]'),
      h(2, 'FAQs'),
      h(3, 'Does this replace staff?'),
      para('No, it augments your team.'),
    ])
    const t = setup({ docJson, siteRoutes: mockSiteRoutes() })
    const job = await t.pipeline.importDoc(DOC_URL, 'ram')
    expect(job.status).toBe('ready')
    expect(job.preview.ctaCount).toBe(1)
    expect(job.preview.bodyHtml).toContain('pv-cta')
    expect(job.preview.bodyHtml).toContain('AI Voice Agent')

    const { done } = t.pipeline.publish(job.id, 'ram')
    await done
    const after = t.store.get(job.id)
    expect(after.status).toBe('sanity_published')
    const published = t.sanity.docs[0]
    const ctaBlock = published.body.find((b) => b._type === 'cta')
    expect(ctaBlock).toMatchObject({ title: 'Discover Rytsense AI Voice Agent', buttonHref: '/ai-voice-agent/', useContactModal: false })
  })

  it('Scenario: invalid CTA destination blocks publishing with a clear error', async () => {
    const docJson = doc([...HEADER, h(2, 'Section'), para('[CTA: Nowhere | /this-page-does-not-exist/]')])
    const t = setup({ docJson, siteRoutes: mockSiteRoutes() })
    const job = await t.pipeline.importDoc(DOC_URL, 'ram')
    expect(job.status).toBe('invalid')
    expect(job.errors.join(' ')).toMatch(/does not match any known page/)
  })

  it('imports a document with a Sidebar CTA end to end, preview shows it, publish stores it on the post', async () => {
    const docJson = doc([
      ...HEADER,
      h(2, 'Section one'),
      para('[SIDEBAR_CTA_START]'),
      para('HEADING: Ready to Build Your First Logistics AI Solution?'),
      para("DESCRIPTION: Let's discuss how AI can improve your logistics operations."),
      para('BUTTON: Discuss Your AI Project'),
      para('URL: /contact-us/'),
      para('[SIDEBAR_CTA_END]'),
      para('A normal paragraph of article content.'),
    ])
    const t = setup({ docJson, siteRoutes: mockSiteRoutes() })
    const job = await t.pipeline.importDoc(DOC_URL, 'ram')
    expect(job.status).toBe('ready')
    expect(job.preview.hasSidebarCta).toBe(true)
    expect(job.preview.sidebarCtaHtml).toContain('pv-sidebar-cta')
    expect(job.preview.sidebarCtaHtml).toContain('Ready to Build Your First Logistics AI Solution?')
    // Not leaked into the article body preview.
    expect(job.preview.bodyHtml).not.toMatch(/SIDEBAR_CTA/)

    const { done } = t.pipeline.publish(job.id, 'ram')
    await done
    const after = t.store.get(job.id)
    expect(after.status).toBe('sanity_published')
    const published = t.sanity.docs[0]
    expect(published.sidebarCta).toEqual({
      heading: 'Ready to Build Your First Logistics AI Solution?',
      subtext: "Let's discuss how AI can improve your logistics operations.",
      buttonText: 'Discuss Your AI Project',
      buttonHref: '/contact-us/',
    })
  })

  it('End-to-end HVAC-style doc: real hyperlink + merged-paragraph CTA + merged-paragraph Sidebar CTA all publish correctly together', async () => {
    const docJson = doc([
      ...HEADER,
      h(2, 'Why HVAC businesses are adopting AI dispatch'),
      para(['Business owners looking to improve their operations can explore our ', rawLink('AI-powered HVAC dispatch system', 'https://rytsensetech.com/hvac/voice-ai-free-trial/'), '.']),
      para('[CTA_START]\u000bHEADING: Never Miss Another HVAC Customer Call\u000bDESCRIPTION: Automate inbound customer calls, qualify service requests and improve customer response times with Rytsense AI Voice Agent.\u000bBUTTON: Explore AI Voice Agent\u000bURL: /ai-voice-agent/\u000bSTYLE: primary\u000b[CTA_END]'),
      para('[SIDEBAR_CTA_START]\u000bHEADING: Ready to Build Your First HVAC AI Solution?\u000bDESCRIPTION: Discover how AI can streamline your HVAC business operations.\u000bBUTTON: Discuss Your AI Project\u000bURL: /contact-us/\u000bSTYLE: primary\u000b[SIDEBAR_CTA_END]'),
      para('[CTA:PRODUCT:ai-voice-agent]'),
      h(2, 'FAQs'),
      h(3, 'Does this replace my dispatch team?'),
      para('No, it augments your team during peak call volume.'),
    ])
    const t = setup({ docJson, siteRoutes: mockSiteRoutes() })
    const job = await t.pipeline.importDoc(DOC_URL, 'ram')

    // 1-6: publisher preview verification.
    expect(job.status).toBe('ready')
    expect(job.errors).toEqual([])
    expect(job.preview.bodyHtml).not.toMatch(/CTA_START|SIDEBAR_CTA|HEADING:|DESCRIPTION:|BUTTON:|URL:|STYLE:/)
    expect(job.preview.bodyHtml).toContain('pv-cta')
    expect(job.preview.bodyHtml).toContain('Never Miss Another HVAC Customer Call')
    expect(job.preview.ctaCount).toBe(2) // CTA_START block + the product CTA marker
    expect(job.preview.hasSidebarCta).toBe(true)
    expect(job.preview.sidebarCtaHtml).toContain('Ready to Build Your First HVAC AI Solution?')
    expect(job.preview.links.some((l) => l.href.includes('voice-ai-free-trial'))).toBe(true)

    // 9: Sanity publishing verification.
    const { done } = t.pipeline.publish(job.id, 'ram')
    await done
    const after = t.store.get(job.id)
    expect(after.status).toBe('sanity_published')
    const published = t.sanity.docs[0]
    expect(published.body.filter((b) => b._type === 'cta')).toHaveLength(2)
    expect(published.body.find((b) => b._type === 'cta' && b.title === 'Never Miss Another HVAC Customer Call')).toMatchObject({ buttonHref: '/ai-voice-agent/' })
    expect(published.sidebarCta).toEqual({
      heading: 'Ready to Build Your First HVAC AI Solution?',
      subtext: 'Discover how AI can streamline your HVAC business operations.',
      buttonText: 'Discuss Your AI Project',
      buttonHref: '/contact-us/',
    })
    const linkedBlock = published.body.find((b) => b._type === 'block' && b.children.some((c) => c.text === 'AI-powered HVAC dispatch system'))
    const linkedSpan = linkedBlock.children.find((c) => c.text === 'AI-powered HVAC dispatch system')
    const linkDef = linkedBlock.markDefs.find((d) => d._key === linkedSpan.marks[0])
    expect(linkDef).toMatchObject({ _type: 'link', href: 'https://rytsensetech.com/hvac/voice-ai-free-trial/' })
    // No raw marker/instruction text anywhere in the published body.
    const publishedBodyText = published.body.filter((b) => b._type === 'block').map((b) => b.children.map((c) => c.text).join('')).join(' ')
    expect(publishedBodyText).not.toMatch(/CTA_START|SIDEBAR_CTA|HEADING:|DESCRIPTION:|BUTTON:|URL:|STYLE:|Internal Link:|Anchor Text:/)

    // 10: website rendering — out of scope for this test suite (no Next.js
    // render pass here); SanityBlogPostLayout.jsx / RcmBlogTemplate.jsx /
    // ChecklistBlogTemplate.jsx already read `post.sidebarCta` and the `cta`
    // body block type directly off this same document shape (confirmed by
    // reading those files — not exercised by this test).
  })

  it('a Sidebar CTA pointing at a page that does not exist blocks publishing with a clear error', async () => {
    const docJson = doc([
      ...HEADER,
      h(2, 'Section'),
      para('[SIDEBAR_CTA_START]'),
      para('HEADING: Ready to talk?'),
      para('BUTTON: Discuss Your AI Project'),
      para('URL: /this-page-does-not-exist/'),
      para('[SIDEBAR_CTA_END]'),
    ])
    const t = setup({ docJson, siteRoutes: mockSiteRoutes() })
    const job = await t.pipeline.importDoc(DOC_URL, 'ram')
    expect(job.status).toBe('invalid')
    expect(job.errors.join(' ')).toMatch(/does not match any known page/)
  })
})
