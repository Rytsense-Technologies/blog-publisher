// docWriter.mjs: doc-plan → Google Docs batchUpdate requests. buildItems/requestsForLines are
// pure and tested directly (no network); writeDocContent/writeTable are tested against
// mockDocsWriter() (fixtures/mocks.mjs) — a minimal in-memory stand-in, not a faithful Docs API
// clone, just enough to exercise the index bookkeeping (especially the table-cell-filling order).
import { describe, it, expect } from 'vitest'
import { loadDocFormat } from '../src/config.mjs'
import { buildItems, requestsForLines, writeDocContent } from '../src/google/docWriter.mjs'
import { mockDocsWriter } from './fixtures/mocks.mjs'

const format = loadDocFormat()

function emptyPlan(overrides = {}) {
  return { metadata: { title: 'T', slug: 's', region: 'global' }, body: [], faqs: [], sidebarCta: null, unsupported: [], ...overrides }
}

describe('buildItems — header + Content marker', () => {
  it('writes only the present metadata fields, then a blank line, then Content', () => {
    const items = buildItems(emptyPlan({ metadata: { title: 'T', slug: 's', region: 'us', seoTitle: 'ST', seoDescription: 'SD' } }), format)
    const texts = items.map((i) => i.text)
    expect(texts).toEqual(['Title: T', 'Slug: s', 'Region: US', 'SEO Title: ST', 'SEO Description: SD', '', 'Content'])
  })

  it('omits a field entirely when the post has none of it (e.g. no Tags)', () => {
    const items = buildItems(emptyPlan({ metadata: { title: 'T', slug: 's', region: 'global' } }), format)
    expect(items.some((i) => i.text?.startsWith('Tags:'))).toBe(false)
  })

  it('omits the Template line for the default template, includes it otherwise', () => {
    const a = buildItems(emptyPlan({ metadata: { title: 'T', slug: 's', region: 'global', templateVariant: 'default' } }), format)
    expect(a.some((i) => i.text?.startsWith('Template:'))).toBe(false)
    const b = buildItems(emptyPlan({ metadata: { title: 'T', slug: 's', region: 'global', templateVariant: 'checklist-v2' } }), format)
    expect(b.some((i) => i.text?.startsWith('Template:'))).toBe(true)
  })
})

describe('buildItems — body', () => {
  it('headings/paragraphs/lists become line items with the right style/bullet', () => {
    const body = [
      { kind: 'heading', level: 2, runs: [{ text: 'Section' }] },
      { kind: 'paragraph', runs: [{ text: 'Hello', bold: true }] },
      { kind: 'list', ordered: false, level: 1, runs: [{ text: 'Item' }] },
    ]
    const items = buildItems(emptyPlan({ body }), format).filter((i) => i.kind === 'line')
    const heading = items.find((i) => i.text === 'Section')
    expect(heading.style).toBe('HEADING_2')
    const list = items.find((i) => i.text === 'Item')
    expect(list.bullet).toEqual({ ordered: false, level: 1 })
    const para = items.find((i) => i.text === 'Hello')
    expect(para.marks).toEqual([{ start: 0, end: 5, text: 'Hello', bold: true }])
  })

  it('an image becomes a literal "Image: … | Alt: … | Caption: …" line', () => {
    const items = buildItems(emptyPlan({ body: [{ kind: 'image', url: 'https://x/p.png', alt: 'A', caption: 'C' }] }), format)
    expect(items.find((i) => i.text?.startsWith('Image:')).text).toBe('Image: https://x/p.png | Alt: A | Caption: C')
  })

  it('a cta becomes a [CTA_START]…[CTA_END] block with HEADING/BUTTON/URL lines', () => {
    const items = buildItems(emptyPlan({ body: [{ kind: 'cta', heading: 'H', buttonText: 'Go', url: '/x/' }] }), format)
    const texts = items.map((i) => i.text)
    const start = texts.indexOf('[CTA_START]')
    expect(texts.slice(start, start + 5)).toEqual(['[CTA_START]', 'HEADING: H', 'BUTTON: Go', 'URL: /x/', '[CTA_END]'])
  })

  it('a table is kept as its own item, not flattened into lines', () => {
    const items = buildItems(emptyPlan({ body: [{ kind: 'table', headers: ['A'], rows: [] }] }), format)
    expect(items.filter((i) => i.kind === 'table')).toHaveLength(1)
  })
})

describe('buildItems — FAQs + sidebar CTA', () => {
  it('FAQs become a Heading2 "FAQs", each question a Heading3, each answer a plain paragraph', () => {
    const faqs = [{ question: 'Q1?', answer: [[{ text: 'A1.' }]] }]
    const items = buildItems(emptyPlan({ faqs }), format).filter((i) => i.kind === 'line')
    const faqHeading = items.find((i) => i.text === 'FAQs')
    expect(faqHeading.style).toBe('HEADING_2')
    const q = items.find((i) => i.text === 'Q1?')
    expect(q.style).toBe('HEADING_3')
    expect(items.find((i) => i.text === 'A1.')).toBeTruthy()
  })

  it('sidebar CTA is written last, as [SIDEBAR_CTA_START]…[SIDEBAR_CTA_END]', () => {
    const items = buildItems(emptyPlan({ sidebarCta: { heading: 'H', buttonText: 'Go', url: '/c/' } }), format)
    const texts = items.map((i) => i.text).filter((t) => t !== undefined)
    expect(texts[texts.length - 1]).toBe('[SIDEBAR_CTA_END]')
    expect(texts).toContain('[SIDEBAR_CTA_START]')
  })
})

describe('requestsForLines', () => {
  it('one insertText for the whole joined text, plus style requests at the right offsets', () => {
    const lines = [
      { text: 'Heading', style: 'HEADING_2', bullet: null, marks: [] },
      { text: 'Bold word.', style: 'NORMAL_TEXT', bullet: null, marks: [{ start: 0, end: 4, bold: true }] },
    ]
    const { requests, endIndex } = requestsForLines(lines, 1)
    expect(requests[0]).toEqual({ insertText: { location: { index: 1 }, text: 'Heading\nBold word.\n' } })
    expect(requests).toContainEqual({ updateParagraphStyle: { range: { startIndex: 1, endIndex: 8 }, paragraphStyle: { namedStyleType: 'HEADING_2' }, fields: 'namedStyleType' } })
    expect(requests).toContainEqual({ updateTextStyle: { range: { startIndex: 9, endIndex: 13 }, textStyle: { bold: true }, fields: 'bold' } })
    expect(endIndex).toBe(1 + 'Heading\nBold word.\n'.length)
  })

  it('a link mark sets link but not underline (Docs underlines links on its own)', () => {
    const lines = [{ text: 'click', style: 'NORMAL_TEXT', bullet: null, marks: [{ start: 0, end: 5, underline: true, link: 'https://x' }] }]
    const { requests } = requestsForLines(lines, 1)
    const styleReq = requests.find((r) => r.updateTextStyle)
    expect(styleReq.updateTextStyle.textStyle).toEqual({ link: { url: 'https://x' } })
    expect(styleReq.updateTextStyle.fields).toBe('link')
  })

  it('a code mark sets the monospace font family (matches extract.mjs\'s MONO_FONTS detection)', () => {
    const lines = [{ text: 'npm install', style: 'NORMAL_TEXT', bullet: null, marks: [{ start: 0, end: 11, code: true }] }]
    const { requests } = requestsForLines(lines, 1)
    const styleReq = requests.find((r) => r.updateTextStyle)
    expect(styleReq.updateTextStyle.textStyle.weightedFontFamily).toEqual({ fontFamily: 'Courier New' })
  })
})

describe('writeDocContent — against mockDocsWriter', () => {
  it('wipes any existing content first (idempotent retry after a crash)', async () => {
    const docs = mockDocsWriter()
    const id = await docs.createDocument({ title: 'T' })
    await docs.batchUpdate(id, [{ insertText: { location: { index: 1 }, text: 'leftover from a previous partial attempt\n' } }])
    await writeDocContent(docs, id, emptyPlan(), format)
    const first = docs.batches[1] // [0] was our own setup insertText above; [1] is writeDocContent's first call
    expect(first.requests[0]).toEqual({ deleteContentRange: { range: { startIndex: 1, endIndex: 41 } } })
  })

  it('a table is inserted, then its cells are filled in descending start-index order', async () => {
    const docs = mockDocsWriter()
    const id = await docs.createDocument({ title: 'T' })
    const plan = emptyPlan({ body: [{ kind: 'table', headers: ['A', 'B'], rows: [[[[{ text: 'r1c1' }]], [[{ text: 'r1c2' }]]]] }] })
    await writeDocContent(docs, id, plan, format)

    const insertTableCall = docs.batches.find((b) => b.requests.some((r) => r.insertTable))
    expect(insertTableCall).toBeTruthy()

    const cellFillCall = docs.batches.find((b) => b.requests.length > 1 && b.requests.every((r) => r.insertText || r.updateTextStyle))
    const insertIndexes = cellFillCall.requests.filter((r) => r.insertText).map((r) => r.insertText.location.index)
    expect(insertIndexes).toEqual([...insertIndexes].sort((a, b) => b - a)) // strictly descending
  })

  it('text after a table continues from a fresh end-of-document index (no overlap)', async () => {
    const docs = mockDocsWriter()
    const id = await docs.createDocument({ title: 'T' })
    const plan = emptyPlan({ body: [
      { kind: 'table', headers: ['A'], rows: [[[[{ text: 'x' }]]]] },
      { kind: 'paragraph', runs: [{ text: 'After the table' }] },
    ] })
    await expect(writeDocContent(docs, id, plan, format)).resolves.not.toThrow()
    const afterTableInsert = docs.batches.flatMap((b) => b.requests).filter((r) => r.insertText?.text === 'After the table\n')
    expect(afterTableInsert).toHaveLength(1)
  })
})
