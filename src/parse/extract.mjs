/**
 * Step 1 of parsing: Google Docs API JSON → an ordered list of simple elements.
 *
 *   { kind: 'paragraph', style, runs, list?: { type: 'bullet'|'number', level } }
 *   { kind: 'image', objectId, alt, contentUri, sourceUri }
 *   { kind: 'table', rows: [[ [runs, runs…] (paragraphs of one cell) ]] }
 *
 * Headings come from the paragraph's namedStyleType (HEADING_1…), never from
 * font size. A run is { text, bold, italic, underline, strike, code, link }.
 * Anything the converter cannot carry over is reported in `warnings` — it is
 * never dropped silently.
 */

const MONO_FONTS = /^(courier new|consolas|roboto mono|source code pro|inconsolata|fira code|courier)$/i

function runFromTextStyle(text, style = {}, warnings) {
  let link = null
  if (style.link) {
    if (style.link.url) link = style.link.url
    else warnings.push(`Link on "${text.trim().slice(0, 40)}" points inside the Google Doc (heading/bookmark) and was kept as plain text.`)
  }
  const font = style.weightedFontFamily?.fontFamily || ''
  return {
    text,
    bold: Boolean(style.bold),
    italic: Boolean(style.italic),
    // Docs underlines link text by default; that is the link style, not an underline mark.
    underline: Boolean(style.underline) && !link,
    strike: Boolean(style.strikethrough),
    code: MONO_FONTS.test(font),
    link,
  }
}

function inlineImage(doc, objectId) {
  const obj = doc.inlineObjects?.[objectId] || doc.positionedObjects?.[objectId]
  const props = obj?.inlineObjectProperties || obj?.positionedObjectProperties
  const embedded = props?.embeddedObject
  return {
    kind: 'image',
    objectId,
    alt: (embedded?.description || embedded?.title || '').trim(),
    contentUri: embedded?.imageProperties?.contentUri || '',
    sourceUri: embedded?.imageProperties?.sourceUri || '',
    isImage: Boolean(embedded?.imageProperties),
  }
}

function listInfo(doc, bullet) {
  if (!bullet) return null
  const level = bullet.nestingLevel || 0
  const nesting = doc.lists?.[bullet.listId]?.listProperties?.nestingLevels?.[level] || {}
  const glyph = nesting.glyphType
  const numbered = Boolean(glyph && glyph !== 'GLYPH_TYPE_UNSPECIFIED' && glyph !== 'NONE')
  return { type: numbered ? 'number' : 'bullet', level: level + 1 }
}

/** Converts one Docs paragraph to elements; images split the paragraph so document order is kept. */
function paragraphElements(doc, paragraph, warnings) {
  const style = paragraph.paragraphStyle?.namedStyleType || 'NORMAL_TEXT'
  const list = listInfo(doc, paragraph.bullet)
  const out = []
  let runs = []
  const flush = () => {
    if (runs.some((r) => r.text.replace(/\n/g, '').length)) out.push({ kind: 'paragraph', style, runs, list })
    runs = []
  }

  for (const el of paragraph.elements || []) {
    if (el.textRun) {
      runs.push(runFromTextStyle(el.textRun.content || '', el.textRun.textStyle, warnings))
    } else if (el.inlineObjectElement) {
      const img = inlineImage(doc, el.inlineObjectElement.inlineObjectId)
      if (!img.isImage) {
        warnings.push('A drawing or chart embedded in the document is not supported. Replace it with an image.')
        out.push({ kind: 'unsupported', what: 'drawing or chart' })
        continue
      }
      flush()
      out.push(img)
    } else if (el.person) {
      const p = el.person.personProperties || {}
      runs.push(runFromTextStyle(p.name || p.email || '', el.person.textStyle, warnings))
    } else if (el.richLink) {
      const p = el.richLink.richLinkProperties || {}
      runs.push(runFromTextStyle(p.title || p.uri || '', { ...(el.richLink.textStyle || {}), link: { url: p.uri } }, warnings))
    } else if (el.horizontalRule || el.pageBreak || el.columnBreak) {
      // Layout only.
    } else if (el.footnoteReference) {
      warnings.push('Footnotes are not supported on the website; the footnote marker was removed. Put the note in the text instead.')
      out.push({ kind: 'unsupported', what: 'footnote' })
    } else if (el.equation) {
      warnings.push('An equation in the document is not supported. Write it as text or an image.')
      out.push({ kind: 'unsupported', what: 'equation' })
    } else if (el.dateElement) {
      const text = el.dateElement.dateElementProperties?.displayText || ''
      if (text) runs.push(runFromTextStyle(text, el.dateElement.textStyle, warnings))
    }
  }
  flush()

  for (const id of paragraph.positionedObjectIds || []) out.push(inlineImage(doc, id))
  return out
}

function cellParagraphs(doc, cell, warnings) {
  const paras = []
  for (const c of cell.content || []) {
    if (!c.paragraph) continue
    for (const el of paragraphElements(doc, c.paragraph, warnings)) {
      if (el.kind === 'paragraph') paras.push(el.runs)
      else if (el.kind === 'image') warnings.push('Images inside table cells are not supported. Move the image out of the table.')
    }
  }
  return paras
}

function walk(doc, content, out, warnings) {
  for (const item of content || []) {
    if (item.paragraph) {
      out.push(...paragraphElements(doc, item.paragraph, warnings))
    } else if (item.table) {
      out.push({
        kind: 'table',
        rows: (item.table.tableRows || []).map((row) => (row.tableCells || []).map((cell) => cellParagraphs(doc, cell, warnings))),
      })
    } else if (item.tableOfContents) {
      warnings.push('The Google Docs table of contents was skipped; the website builds its own from the H2 headings.')
    }
    // sectionBreak: layout only.
  }
}

/** Main entry: returns { title, elements, warnings }. Uses the first tab when the document has tabs. */
export function extractElements(doc) {
  const warnings = []
  const elements = []
  const body = doc.body || doc.tabs?.[0]?.documentTab?.body
  const source = doc.body ? doc : { ...doc, ...(doc.tabs?.[0]?.documentTab || {}) }
  if (!doc.body && (doc.tabs?.length || 0) > 1) warnings.push('Only the first tab of the document was read.')
  walk(source, body?.content, elements, warnings)
  return { documentTitle: doc.title || '', elements, warnings: [...new Set(warnings)] }
}

export function runsText(runs) {
  return (runs || []).map((r) => r.text).join('').replace(/\n+$/, '')
}
