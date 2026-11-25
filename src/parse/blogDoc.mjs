/**
 * Step 2 of parsing: ordered elements → blog parts.
 *
 *   { meta, title, body: nodes[], faqs: [{ question, answer: runs[][] }], sidebarCta, warnings, errors }
 *
 * Body nodes:
 *   { type: 'block', style: 'normal'|'h2'|'h3'|'h4'|'blockquote', list?, runs }
 *   { type: 'image', source: { kind: 'embedded', contentUri, objectId } | { kind: 'url', url }, alt, caption }
 *   { type: 'table', headers: string[], rows: runs[][][] }
 *
 * All label text comes from config/doc-format.json (see DOC-FORMAT.md).
 */
import { runsText } from './extract.mjs'
import { normalizeLabel } from '../util/misc.mjs'
import { matchInlineCta, matchPresetCta, isCtaBlockStart, isCtaBlockEnd, parseDetailedCtaBlock, looksLikeMalformedCta, isSidebarCtaBlockStart, isSidebarCtaBlockEnd, parseSidebarCtaBlock, looksLikeMalformedSidebarCta } from './ctaMarkers.mjs'

const HEADING_LEVEL = { TITLE: 1, HEADING_1: 1, HEADING_2: 2, HEADING_3: 3, HEADING_4: 4, HEADING_5: 5, HEADING_6: 6 }

const cleanText = (t) => String(t || '').replace(/\u000b/g, '\n').replace(/\n+$/, '').trim()
const elText = (el) => cleanText(runsText(el.runs))
const headingLevel = (el) => (el.kind === 'paragraph' && !el.list ? HEADING_LEVEL[el.style] || 0 : 0)

function buildLabelIndex(format) {
  const index = new Map()
  for (const [field, labels] of Object.entries(format.metadataLabels)) {
    for (const label of labels) index.set(normalizeLabel(label), field)
  }
  return index
}

/**
 * Splits a run list at embedded line breaks. A Google Docs paragraph can
 * contain more than one visual line when the writer used Shift+Enter (a
 * manual line break within one paragraph, not a new paragraph) — e.g.
 * "Banner Image URL: …[Shift+Enter]Banner Image Alt: …" is ONE Docs
 * paragraph/element, not two. The API represents that break as a literal
 * "\u000b" (vertical tab) inside a run's text. Each resulting line keeps
 * only the runs (and therefore the hyperlink) that actually belong to it.
 */
function splitRunsByLine(runs) {
  const lines = [[]]
  for (const r of runs || []) {
    const parts = String(r.text || '').replace(/\u000b/g, '\n').split('\n')
    parts.forEach((part, idx) => {
      if (idx > 0) lines.push([])
      if (part) lines[lines.length - 1].push({ ...r, text: part })
    })
  }
  return lines
}

/** A paragraph's non-empty visual lines as plain text (see splitRunsByLine above). */
function textLines(el) {
  return splitRunsByLine(el.runs).map((r) => cleanText(runsText(r))).filter(Boolean)
}

/**
 * Consumes a [KIND_START]…[KIND_END] block starting at els[startElIndex],
 * line `startLineIndex` (an index into that element's textLines()).
 * Tolerant of the block spanning many paragraphs — one field per paragraph,
 * the normal case — OR being merged into one paragraph via Shift+Enter (the
 * same Google Docs/Apps Script authoring artifact already handled for
 * "Label: value" header metadata by splitRunsByLine above): a
 * content-generation script that inserts a whole multi-line block with one
 * insertText() call produces manual line breaks, not new paragraphs, so
 * [CTA_START]/HEADING/.../[CTA_END] can all land inside a single element.
 * Returns the field lines between START and END, whether END was found, and
 * the `els` index consumption stopped at (the caller resumes after it).
 */
function consumeMarkerBlock(els, startElIndex, startLineIndex, isEnd, kindLabel, errors) {
  const lines = []
  let endFound = false
  let endElIndex = startElIndex
  for (let ei = startElIndex; ei < els.length; ei++) {
    endElIndex = ei
    const inner = els[ei]
    if (inner.kind !== 'paragraph') {
      errors.push(`A [${kindLabel}_START]…[${kindLabel}_END] block can only contain text lines (found an image or table). Move it out of the block.`)
      continue
    }
    const innerLines = textLines(inner)
    const fromLine = ei === startElIndex ? startLineIndex + 1 : 0
    for (let li = fromLine; li < innerLines.length; li++) {
      if (isEnd(innerLines[li])) { endFound = true; break }
      lines.push(innerLines[li])
    }
    if (endFound) break
  }
  return { lines, endFound, endElIndex }
}

/**
 * "Internal Link:" / "Anchor Text: …" / "URL: …" (or "Destination: …") is
 * link-INSTRUCTION text, not a Google Docs hyperlink — some content lands in
 * the Doc this way instead of a real Ctrl+K link. It is never auto-converted
 * into a link (that would be exactly the auto-generation the authoring rules
 * forbid); it is flagged so the author fixes the Doc instead. Same
 * multi-paragraph-or-merged-paragraph tolerance as consumeMarkerBlock above.
 */
const LINK_INSTRUCTION_HEADER_RE = /^internal\s*links?\s*:?$/i
const LINK_INSTRUCTION_FIELD_RE = /^(anchor\s*text|url|destination)\s*:/i

function collectLinkInstructionLines(els, startElIndex, startLineIndex) {
  const fields = []
  let endElIndex = startElIndex - 1
  let first = true
  scan: for (let ei = startElIndex; ei < els.length; ei++) {
    const inner = els[ei]
    if (inner.kind !== 'paragraph') break scan
    const innerLines = textLines(inner)
    const fromLine = ei === startElIndex ? startLineIndex : 0
    for (let li = fromLine; li < innerLines.length; li++) {
      const t = innerLines[li]
      if (first && LINK_INSTRUCTION_HEADER_RE.test(t)) { first = false; endElIndex = ei; continue }
      first = false
      if (!LINK_INSTRUCTION_FIELD_RE.test(t)) break scan
      fields.push(t)
      endElIndex = ei
    }
  }
  return { fields, endElIndex }
}

/**
 * "Label: value" → every recognised [field, value, linkUrl] inside the
 * element. Returns an array (possibly empty, possibly more than one — see
 * splitRunsByLine above) rather than a single match, since one Docs
 * paragraph can carry multiple "Label: value" lines.
 */
function matchMetaLine(el, labelIndex) {
  if (el.kind !== 'paragraph' || el.list) return []
  const matches = []
  for (const lineRuns of splitRunsByLine(el.runs)) {
    const text = cleanText(runsText(lineRuns))
    if (!text) continue
    const colon = text.indexOf(':')
    if (colon < 1 || colon > 40) continue
    const field = labelIndex.get(normalizeLabel(text.slice(0, colon)))
    if (!field) continue
    const link = lineRuns.find((r) => r.link)?.link || ''
    matches.push([field, text.slice(colon + 1).trim(), link])
  }
  return matches
}

function metaFromTable(table, labelIndex) {
  const found = []
  for (const row of table.rows) {
    if (row.length < 2) return null
    const label = cleanText(runsText(row[0][0] || []))
    const field = labelIndex.get(normalizeLabel(label))
    if (!field) continue
    const valueParas = row[1] || []
    const value = valueParas.map((p) => cleanText(runsText(p))).join(' ').trim()
    const link = valueParas.flat().find((r) => r.link)?.link || ''
    found.push([field, value, link])
  }
  return found.length >= 2 ? found : null
}

const startsWithAny = (text, prefixes) => {
  const lower = text.toLowerCase()
  return prefixes.find((p) => lower.startsWith(p.toLowerCase())) || null
}

/** Drops `prefix` from the start of a run list (used for "Q:" / "A:"). */
function stripPrefix(runs, prefixLength) {
  const out = []
  let remaining = prefixLength
  for (const r of runs) {
    if (remaining <= 0) { out.push(r); continue }
    if (r.text.length <= remaining) { remaining -= r.text.length; continue }
    out.push({ ...r, text: r.text.slice(remaining) })
    remaining = 0
  }
  if (out[0]) out[0] = { ...out[0], text: out[0].text.replace(/^\s+/, '') }
  return out
}

/** "Image: https://… | Alt: … | Caption: …" */
function parseImageLine(el, format) {
  if (el.kind !== 'paragraph' || el.list) return null
  const text = elText(el)
  const prefix = startsWithAny(text, format.imageLine.prefixes)
  if (!prefix) return null
  const parts = text.slice(prefix.length).split('|').map((s) => s.trim())
  const link = el.runs.find((r) => r.link)?.link
  const url = link || parts[0]
  let alt = ''
  let caption = ''
  for (const part of parts.slice(1)) {
    const a = startsWithAny(part, format.imageLine.altPrefixes)
    const c = startsWithAny(part, format.imageLine.captionPrefixes)
    if (a) alt = part.slice(a.length).trim()
    else if (c) caption = part.slice(c.length).trim()
  }
  return { type: 'image', source: { kind: 'url', url }, alt, caption }
}

function isMarker(el, format) {
  if (el.kind !== 'paragraph') return false
  const t = normalizeLabel(elText(el))
  return format.contentStartMarkers.some((m) => normalizeLabel(m) === t)
}

function toBodyNode(el, errors, warnings) {
  if (el.kind === 'paragraph') {
    const level = headingLevel(el)
    let style = 'normal'
    if (level === 1) {
      style = 'h2'
      warnings.push(`Extra Heading 1 "${elText(el).slice(0, 50)}" was converted to H2 — a post has one H1 (the title).`)
    } else if (level === 2) style = 'h2'
    else if (level === 3) style = 'h3'
    else if (level >= 4) style = 'h4'
    return { type: 'block', style, list: el.list || undefined, runs: el.runs }
  }
  if (el.kind === 'image') {
    return {
      type: 'image',
      source: { kind: 'embedded', contentUri: el.contentUri, objectId: el.objectId },
      alt: el.alt,
      caption: '',
    }
  }
  if (el.kind === 'table') {
    if (!el.rows.length) return null
    const [head, ...rest] = el.rows
    return {
      type: 'table',
      headers: head.map((cell) => cell.map((p) => cleanText(runsText(p))).join(' ')),
      rows: rest,
    }
  }
  if (el.kind === 'unsupported') {
    errors.push(`The document contains a ${el.what}, which the website cannot show. Replace it, then import again.`)
  }
  return null
}

export function parseBlogDocument({ elements, warnings: extractWarnings = [], documentTitle = '' }, format) {
  const warnings = [...extractWarnings]
  const errors = []
  const labelIndex = buildLabelIndex(format)
  const meta = {}
  const metaLinks = {}
  const setMeta = ([field, value, link]) => {
    if (meta[field] !== undefined && meta[field] !== value) warnings.push(`"${format.metadataLabels[field][0]}" appears twice; the first value is used.`)
    if (meta[field] === undefined) {
      meta[field] = value
      if (link) metaLinks[field] = link
    }
  }

  // ── Header: title + metadata, up to the content marker (or the first non-metadata element).
  const markerIndex = elements.findIndex((el) => isMarker(el, format))
  let titleFromHeading = ''
  let i = 0
  const headerEnd = markerIndex >= 0 ? markerIndex : elements.length

  // Without a "Content" marker, the header/body boundary has to be inferred.
  // A line that isn't a recognised label (a typo, or a field the writer
  // invented, e.g. "Featured Image:" before "Featured Image" was added as an
  // alias) must NOT be read as "the body has started" if a real metadata
  // line still follows it — otherwise everything after that one bad line
  // silently stops being treated as metadata. Pre-scan for the last index
  // that genuinely matches a known label, so a stray unrecognised line in
  // the middle of an otherwise well-formed header is just ignored (with a
  // warning) instead of truncating the rest of the header.
  //
  // That lookahead must stop once the article has unmistakably started — a
  // real Heading 2+ section, or a CTA/Sidebar-CTA marker — and never run to
  // the end of the whole document. Without a stop condition, a real CTA or
  // Sidebar CTA block's own "URL:" field (anywhere in the article, possibly
  // near the very end) collides with "URL" being a recognised alias for the
  // "Slug" metadata field (DOC-FORMAT.md: "a full post URL also works"), so
  // it gets mistaken for a late metadata line — pushing the boundary past
  // the entire article body and discarding it as ignored header text.
  let lastMetaIndex = -1
  if (markerIndex < 0) {
    for (let j = 0; j < headerEnd; j++) {
      const el = elements[j]
      if (headingLevel(el) >= 2) break
      if (el.kind === 'paragraph') {
        const bodyHasStarted = textLines(el).some(
          (t) => isCtaBlockStart(t) || isSidebarCtaBlockStart(t) || Boolean(matchInlineCta(t)) || Boolean(matchPresetCta(t, format.ctaLibrary || {})),
        )
        if (bodyHasStarted) break
      }
      if (matchMetaLine(el, labelIndex).length || (el.kind === 'table' && metaFromTable(el, labelIndex))) lastMetaIndex = j
    }
  }

  for (; i < headerEnd; i++) {
    const el = elements[i]
    const m = matchMetaLine(el, labelIndex)
    if (m.length) { m.forEach(setMeta); continue }
    if (el.kind === 'table') {
      const rows = metaFromTable(el, labelIndex)
      if (rows) { rows.forEach(setMeta); continue }
    }
    if (headingLevel(el) === 1 && !titleFromHeading) { titleFromHeading = elText(el); continue }
    if (markerIndex >= 0 || i <= lastMetaIndex) {
      if (el.kind === 'paragraph' && elText(el)) warnings.push(`Header line ignored (not a known label): "${elText(el).slice(0, 60)}"`)
      continue
    }
    break // no marker, and no more recognised metadata ahead: the body has started
  }
  const bodyElements = elements.slice(markerIndex >= 0 ? markerIndex + 1 : i)

  // ── Title
  let title = (meta.title || '').trim()
  let bodyStart = 0
  if (!title && titleFromHeading) title = titleFromHeading
  if (!title) {
    const firstH1 = bodyElements.findIndex((el) => headingLevel(el) === 1)
    if (firstH1 === 0) { title = elText(bodyElements[0]); bodyStart = 1 }
  }
  // Drop a leading H1 that repeats the title (the template renders the title as the page H1).
  if (bodyStart === 0 && bodyElements[0] && headingLevel(bodyElements[0]) === 1 && elText(bodyElements[0]) === title) bodyStart = 1
  if (!title && documentTitle) {
    warnings.push('No Title label or Heading 1 found; the Google Doc file name was used as the title.')
    title = documentTitle.trim()
  }

  // ── Body + FAQ section
  const body = []
  const faqs = []
  let sidebarCta = null
  const faqHeadings = new Set(format.faqHeadings.map(normalizeLabel))
  let faqLevel = 0
  let current = null

  const els = bodyElements.slice(bodyStart)
  for (let k = 0; k < els.length; k++) {
    const el = els[k]
    const level = headingLevel(el)

    if (level && faqHeadings.has(normalizeLabel(elText(el)))) {
      faqLevel = level
      continue
    }
    if (faqLevel && level && level <= faqLevel) faqLevel = 0 // FAQ section ended

    // ── CTA / Sidebar CTA markers and link-instruction text are recognised
    // BEFORE the FAQ-answer handling below — and regardless of faqLevel —
    // because a block (or its START marker, merged via Shift+Enter onto the
    // tail of the last FAQ answer's own paragraph: a known content-generation
    // artifact, see consumeMarkerBlock above) can legitimately sit right
    // after the FAQs. It must never be silently absorbed as literal FAQ
    // answer or body text. Markers are looked for on every visual LINE of a
    // paragraph, not just its whole text, for the same reason. Any real
    // prose sharing the SAME paragraph BEFORE the marker line is preserved
    // via emitLeading — routed to wherever this element would otherwise have
    // gone (the current FAQ's answer, or a normal body block) — never
    // dropped; ordinary paragraphs with no marker on any line fall through
    // unchanged to FAQ-answer handling / toBodyNode below, exactly as before.
    if (el.kind === 'paragraph') {
      const text = elText(el)
      const rawLines = splitRunsByLine(el.runs)
      const rawTexts = rawLines.map((r) => cleanText(runsText(r)))

      const emitLeading = (rawIndex) => {
        if (rawIndex <= 0) return
        const leadingLineArrays = rawLines.slice(0, rawIndex).filter((_, li) => rawTexts[li])
        if (!leadingLineArrays.length) return
        const runs = leadingLineArrays.flatMap((lr, li) =>
          li === 0 ? lr : [{ text: '\n', bold: false, italic: false, underline: false, strike: false, code: false, link: null }, ...lr],
        )
        if (faqLevel) {
          if (current) {
            current.answer.push(el.list ? [{ text: '• ', bold: false, italic: false, underline: false, strike: false, code: false, link: null }, ...runs] : runs)
          } else {
            errors.push(`FAQ text "${runsText(runs).slice(0, 50)}" has no question above it.`)
          }
        } else {
          body.push({ type: 'block', style: level === 2 ? 'h2' : level === 3 ? 'h3' : level >= 4 ? 'h4' : 'normal', list: el.list || undefined, runs })
        }
      }

      const inlineResults = rawTexts.map((t) => (t ? matchInlineCta(t) : null))
      const inlineRawIdx = inlineResults.findIndex(Boolean)
      if (inlineRawIdx >= 0) {
        emitLeading(inlineRawIdx)
        body.push(inlineResults[inlineRawIdx])
        continue
      }

      const presetResults = rawTexts.map((t) => (t ? matchPresetCta(t, format.ctaLibrary || {}) : null))
      const presetRawIdx = presetResults.findIndex(Boolean)
      if (presetRawIdx >= 0) {
        emitLeading(presetRawIdx)
        const preset = presetResults[presetRawIdx]
        if (preset.error) errors.push(preset.error)
        else body.push(preset)
        continue
      }

      // ── Sidebar CTA marker — distinct from [CTA_START]…[CTA_END] below: it
      // never occupies a body position (the card renders beside the article,
      // not inline), so its lines are consumed here but nothing is pushed to
      // `body`.
      const sidebarRawIdx = rawTexts.findIndex((t) => t && isSidebarCtaBlockStart(t))
      if (sidebarRawIdx >= 0) {
        emitLeading(sidebarRawIdx)
        const { lines: fieldLines, endFound, endElIndex } = consumeMarkerBlock(els, k, sidebarRawIdx, isSidebarCtaBlockEnd, 'SIDEBAR_CTA', errors)
        if (!endFound) errors.push('[SIDEBAR_CTA_START] has no matching [SIDEBAR_CTA_END]. Everything after it to the end of the document was treated as part of the Sidebar CTA block.')
        const built = parseSidebarCtaBlock(fieldLines)
        if (sidebarCta) {
          warnings.push('A second [SIDEBAR_CTA_START]…[SIDEBAR_CTA_END] block was found; only the first one is used.')
        } else {
          warnings.push(...built.warnings)
          errors.push(...built.errors)
          sidebarCta = built.node
        }
        k = endElIndex
        continue
      }

      if (looksLikeMalformedSidebarCta(text)) {
        errors.push(`"${text.slice(0, 80)}" looks like a Sidebar CTA marker but does not match [SIDEBAR_CTA_START]…[SIDEBAR_CTA_END]. See DOC-FORMAT.md.`)
        continue
      }

      const ctaRawIdx = rawTexts.findIndex((t) => t && isCtaBlockStart(t))
      if (ctaRawIdx >= 0) {
        emitLeading(ctaRawIdx)
        const { lines: fieldLines, endFound, endElIndex } = consumeMarkerBlock(els, k, ctaRawIdx, isCtaBlockEnd, 'CTA', errors)
        if (!endFound) errors.push('[CTA_START] has no matching [CTA_END]. Everything after it to the end of the document was treated as part of the CTA block.')
        const built = parseDetailedCtaBlock(fieldLines)
        warnings.push(...built.warnings)
        errors.push(...built.errors)
        body.push(built.node)
        k = endElIndex
        continue
      }

      if (looksLikeMalformedCta(text)) {
        errors.push(`"${text.slice(0, 80)}" looks like a CTA marker but does not match a known format. Use [CTA: text | url], [CTA_START]…[CTA_END], or [CTA:NAME]. See DOC-FORMAT.md.`)
        continue
      }

      // ── Link-instruction text ("Internal Link: / Anchor Text: … / URL: …")
      // — never a real hyperlink, never auto-converted into one. Flagged as a
      // publish-blocking error so the author adds a real Ctrl+K hyperlink
      // and removes this text, instead of it silently publishing as visible
      // instructional content in the article.
      const linkInstrRawIdx = rawTexts.findIndex((t) => t && (LINK_INSTRUCTION_HEADER_RE.test(t) || /^anchor\s*text\s*:/i.test(t)))
      if (linkInstrRawIdx >= 0) {
        const { fields, endElIndex } = collectLinkInstructionLines(els, k, linkInstrRawIdx)
        const anchor = fields.find((f) => /^anchor\s*text\s*:/i.test(f))
        const url = fields.find((f) => /^(url|destination)\s*:/i.test(f))
        if (anchor && url) {
          emitLeading(linkInstrRawIdx)
          const anchorVal = anchor.replace(/^anchor\s*text\s*:/i, '').trim()
          const urlVal = url.replace(/^(url|destination)\s*:/i, '').trim()
          errors.push(
            `Found link-instruction text instead of a real hyperlink ("${anchorVal}" → ${urlVal}). Select "${anchorVal}" in the Google Doc and press Ctrl+K to insert ${urlVal} as a real hyperlink, then delete this instructional text, then re-import. Text like "Internal Link: / Anchor Text: / URL:" is never auto-converted into a link.`,
          )
          k = endElIndex
          continue
        }
      }
    }

    if (faqLevel) {
      if (el.kind !== 'paragraph') {
        errors.push('Only text is supported inside the FAQ section (found an image or table). Move it above the FAQs.')
        continue
      }
      const text = elText(el)
      if (!text) continue
      const qPrefix = startsWithAny(text, format.faqQuestionPrefixes)
      const aPrefix = startsWithAny(text, format.faqAnswerPrefixes)
      const allBold = el.runs.filter((r) => r.text.trim()).every((r) => r.bold)
      const isQuestion = level > faqLevel || qPrefix || (!aPrefix && allBold && text.endsWith('?'))
      if (isQuestion) {
        const question = qPrefix ? text.slice(qPrefix.length).trim() : text
        current = { question, answer: [] }
        faqs.push(current)
      } else if (!current) {
        errors.push(`FAQ text "${text.slice(0, 50)}" has no question above it.`)
      } else {
        const rawText = runsText(el.runs).toLowerCase()
        let runs = aPrefix ? stripPrefix(el.runs, rawText.indexOf(aPrefix.toLowerCase()) + aPrefix.length) : el.runs
        if (el.list) {
          runs = [{ text: '• ', bold: false, italic: false, underline: false, strike: false, code: false, link: null }, ...runs]
        }
        current.answer.push(runs)
      }
      continue
    }

    const imageLine = parseImageLine(el, format)
    if (imageLine) { body.push(imageLine); continue }

    // "Caption: …" directly after an image belongs to that image.
    const prev = body[body.length - 1]
    if (prev?.type === 'image' && el.kind === 'paragraph') {
      const c = startsWithAny(elText(el), format.imageLine.captionPrefixes)
      if (c) { prev.caption = elText(el).slice(c.length).trim(); continue }
    }

    const node = toBodyNode(el, errors, warnings)
    if (node) body.push(node)
  }

  for (const f of faqs) {
    if (!f.answer.length) errors.push(`FAQ "${f.question.slice(0, 60)}" has no answer.`)
  }

  return { meta, metaLinks, title, body, faqs, sidebarCta, warnings: [...new Set(warnings)], errors }
}
