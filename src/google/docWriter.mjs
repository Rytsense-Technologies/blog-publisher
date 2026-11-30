/**
 * Doc-plan (src/convert/fromPortableText.mjs) → a real Google Doc, written through
 * docsClient.mjs's batchUpdate/createDocument. Produces exactly the layout DOC-FORMAT.md
 * documents (metadata header, "Content" marker, article body, FAQs, sidebar CTA at the end —
 * confirmed safe: blogDoc.mjs recognises CTA/Sidebar-CTA markers "regardless of faqLevel", so a
 * sidebar CTA block after the FAQ section parses correctly), so the regenerated Doc is parsed
 * identically to a hand-written one by blogDoc.mjs — re-update, forever after, just works.
 *
 * `buildItems` is pure and synchronous (fully unit-testable without a network call). Only
 * `writeDocContent` talks to Google, and only for two reasons: applying the batched requests,
 * and re-reading the live document structure right after a table insert (its cells' real start
 * indices aren't returned by batchUpdate's response — rather than reimplement a table's internal
 * index bookkeeping by hand, one documents.get() reads it back).
 *
 * Known, deliberate fidelity limits (documented rather than silently wrong):
 *  - Table cells may keep one trailing blank paragraph (Google auto-creates one per cell; moving
 *    the real content before it without a second structural-boundary delete was judged safer).
 *  - Nested list levels beyond the first may flatten to level 1 — the Docs API infers nesting
 *    from paragraph indentation at the time of createParagraphBullets, not from an explicit level
 *    parameter, which this writer does not attempt to fake via indentation heuristics.
 *  - A legacy `blockquote` style downgrades to a plain paragraph (DOC-FORMAT.md has no way to
 *    author one) — the text itself is kept, only that one visual style is not.
 */
import { REGION_DISPLAY } from '../convert/fromPortableText.mjs'

function line(text, { style = 'NORMAL_TEXT', bullet = null, marks = [] } = {}) {
  return { text, style, bullet, marks }
}

/** runs[] (plan format) → one line's flat text + character-range marks. */
function lineFromRuns(runs = []) {
  let text = ''
  const marks = []
  for (const r of runs) {
    const start = text.length
    text += r.text || ''
    const end = text.length
    if (end > start && (r.bold || r.italic || r.underline || r.strike || r.code || r.link)) marks.push({ start, end, ...r })
  }
  return { text, marks }
}

function headerLines(metadata, format) {
  const label = (field) => format.metadataLabels[field][0]
  const out = []
  const push = (field, value) => value && out.push(line(`${label(field)}: ${value}`))
  push('title', metadata.title)
  push('slug', metadata.slug)
  push('region', REGION_DISPLAY[metadata.region] || metadata.region)
  push('seoTitle', metadata.seoTitle)
  push('seoDescription', metadata.seoDescription)
  push('excerpt', metadata.excerpt)
  push('author', metadata.author)
  push('category', metadata.category)
  push('tags', metadata.tags)
  if (metadata.templateVariant && metadata.templateVariant !== 'default') {
    const aliases = format.templateAliases?.[metadata.templateVariant]
    push('templateVariant', (aliases && (aliases[1] || aliases[0])) || metadata.templateVariant)
  }
  push('bannerImageUrl', metadata.bannerImageUrl)
  push('bannerImageAlt', metadata.bannerImageAlt)
  if (metadata.showcaseImageUrl) {
    push('showcaseImageUrl', metadata.showcaseImageUrl)
    push('showcaseImageAlt', metadata.showcaseImageAlt)
  }
  push('focusKeyword', metadata.focusKeyword)
  push('publishedAt', metadata.publishedAt)
  out.push(line(''))
  out.push(line(format.contentStartMarkers[0]))
  return out
}

function imageLine(node) {
  const parts = [`Image: ${node.url}`]
  if (node.alt) parts.push(`Alt: ${node.alt}`)
  if (node.caption) parts.push(`Caption: ${node.caption}`)
  return line(parts.join(' | '))
}

function ctaLines(node, startMark, endMark, labels) {
  const out = [line(startMark)]
  out.push(line(`${labels.heading}: ${node.heading}`))
  if (node.description) out.push(line(`${labels.description}: ${node.description}`))
  out.push(line(`${labels.buttonText}: ${node.buttonText || 'Learn More'}`))
  out.push(line(`${labels.url}: ${node.url}`))
  out.push(line(endMark))
  return out
}

const CTA_LABELS = { heading: 'HEADING', description: 'DESCRIPTION', buttonText: 'BUTTON', url: 'URL' }

function faqLines(faqs = []) {
  if (!faqs.length) return []
  const out = [line('FAQs', { style: 'HEADING_2' })]
  for (const f of faqs) {
    out.push(line(f.question, { style: 'HEADING_3' }))
    const paragraphs = f.answer.length ? f.answer : [[]]
    for (const runs of paragraphs) {
      const { text, marks } = lineFromRuns(runs)
      out.push(line(text, { marks }))
    }
  }
  return out
}

/**
 * The full ordered list of items to write: either `{ kind: 'line', ...line }` or
 * `{ kind: 'table', table }`. Pure and synchronous — no network, fully unit-testable.
 */
export function buildItems(plan, format) {
  const items = []
  const pushLines = (lines) => lines.forEach((l) => items.push({ kind: 'line', ...l }))
  pushLines(headerLines(plan.metadata, format))
  for (const node of plan.body) {
    if (node.kind === 'table') {
      items.push({ kind: 'table', table: node })
    } else if (node.kind === 'heading') {
      const { text, marks } = lineFromRuns(node.runs)
      items.push({ kind: 'line', ...line(text, { style: `HEADING_${node.level}`, marks }) })
    } else if (node.kind === 'list') {
      const { text, marks } = lineFromRuns(node.runs)
      items.push({ kind: 'line', ...line(text, { marks, bullet: { ordered: node.ordered, level: node.level || 1 } }) })
    } else if (node.kind === 'image') {
      items.push({ kind: 'line', ...imageLine(node) })
    } else if (node.kind === 'cta') {
      pushLines(ctaLines(node, '[CTA_START]', '[CTA_END]', CTA_LABELS))
    } else {
      const { text, marks } = lineFromRuns(node.runs)
      items.push({ kind: 'line', ...line(text, { marks }) })
    }
  }
  pushLines(faqLines(plan.faqs))
  if (plan.sidebarCta) pushLines(ctaLines(plan.sidebarCta, '[SIDEBAR_CTA_START]', '[SIDEBAR_CTA_END]', CTA_LABELS))
  return items
}

/** One line's text style → a Docs API TextStyle + its field mask, or null if there's nothing to set. */
function textStyleRequest(range, mark) {
  const style = {}
  const fields = []
  if (mark.bold) { style.bold = true; fields.push('bold') }
  if (mark.italic) { style.italic = true; fields.push('italic') }
  if (mark.underline && !mark.link) { style.underline = true; fields.push('underline') } // Docs underlines links itself
  if (mark.strike) { style.strikethrough = true; fields.push('strikethrough') }
  if (mark.code) { style.weightedFontFamily = { fontFamily: 'Courier New' }; fields.push('weightedFontFamily') }
  if (mark.link) { style.link = { url: mark.link }; fields.push('link') }
  if (!fields.length) return null
  return { updateTextStyle: { range, textStyle: style, fields: fields.join(',') } }
}

/** One insertText + its paragraph/bullet/text-style requests, for a contiguous run of lines starting at `startIndex`. */
export function requestsForLines(lines, startIndex) {
  const text = lines.map((l) => l.text).join('\n') + (lines.length ? '\n' : '')
  const requests = text ? [{ insertText: { location: { index: startIndex }, text } }] : []
  let offset = startIndex
  for (const l of lines) {
    const lineStart = offset
    const lineEnd = offset + l.text.length
    if (l.style && l.style !== 'NORMAL_TEXT') {
      requests.push({ updateParagraphStyle: { range: { startIndex: lineStart, endIndex: lineEnd || lineStart }, paragraphStyle: { namedStyleType: l.style }, fields: 'namedStyleType' } })
    }
    if (l.bullet) {
      requests.push({
        createParagraphBullets: {
          range: { startIndex: lineStart, endIndex: lineEnd || lineStart },
          bulletPreset: l.bullet.ordered ? 'NUMBERED_DECIMAL_ALPHA_ROMAN' : 'BULLET_DISC_CIRCLE_SQUARE',
        },
      })
    }
    for (const m of l.marks || []) {
      if (m.end <= m.start) continue
      const req = textStyleRequest({ startIndex: lineStart + m.start, endIndex: lineStart + m.end }, m)
      if (req) requests.push(req)
    }
    offset = lineEnd + 1
  }
  return { requests, endIndex: offset }
}

/** Finds the table we just inserted (always the last one — tables are only ever appended at the live end). */
function findLastTable(structure) {
  const content = structure.body?.content || []
  for (let i = content.length - 1; i >= 0; i--) if (content[i].table) return content[i].table
  return null
}

function endOfDocument(structure) {
  const content = structure.body?.content || []
  const last = content[content.length - 1]
  return last ? last.endIndex - 1 : 1
}

async function writeTable(docsClient, documentId, table, cursor) {
  const headerRow = table.headers?.length ? [table.headers.map((h) => [[{ text: h }]])] : []
  const rows = [...headerRow, ...(table.rows || [])]
  const rowCount = rows.length || 1
  const colCount = rows[0]?.length || table.headers?.length || 1
  await docsClient.batchUpdate(documentId, [{ insertTable: { rows: rowCount, columns: colCount, location: { index: cursor } } }])

  const structure = await docsClient.getDocumentStructure(documentId)
  const tableEl = findLastTable(structure)
  const cellStarts = []
  tableEl?.tableRows?.forEach((tr, r) => {
    tr.tableCells?.forEach((tc, c) => {
      const startIndex = tc.content?.[0]?.startIndex
      if (startIndex != null) cellStarts.push({ r, c, startIndex })
    })
  })
  cellStarts.sort((a, b) => b.startIndex - a.startIndex) // descending: fills don't shift indices of cells not yet filled

  const requests = []
  for (const { r, c, startIndex } of cellStarts) {
    const paragraphs = rows[r]?.[c] || [[]]
    const lines = paragraphs.map((runs) => {
      const { text, marks } = lineFromRuns(runs)
      return line(text, { marks })
    })
    requests.push(...requestsForLines(lines, startIndex).requests)
  }
  if (requests.length) await docsClient.batchUpdate(documentId, requests)

  const after = await docsClient.getDocumentStructure(documentId)
  return endOfDocument(after)
}

/**
 * Writes the whole plan into an already-created Google Doc. Idempotent: any existing body
 * content is wiped first, so retrying after a crash mid-write (see src/jobs/sanityImport.mjs)
 * never duplicates content on top of a partial previous attempt.
 */
export async function writeDocContent(docsClient, documentId, plan, format) {
  const before = await docsClient.getDocumentStructure(documentId)
  const existingEnd = endOfDocument(before)
  if (existingEnd > 1) {
    await docsClient.batchUpdate(documentId, [{ deleteContentRange: { range: { startIndex: 1, endIndex: existingEnd } } }])
  }
  const items = buildItems(plan, format)
  let cursor = 1
  let segment = []
  const flush = async () => {
    if (!segment.length) return
    const { requests, endIndex } = requestsForLines(segment, cursor)
    if (requests.length) await docsClient.batchUpdate(documentId, requests)
    cursor = endIndex
    segment = []
  }
  for (const item of items) {
    if (item.kind === 'table') {
      await flush()
      cursor = await writeTable(docsClient, documentId, item.table, cursor)
    } else {
      segment.push(item)
    }
  }
  await flush()
}
