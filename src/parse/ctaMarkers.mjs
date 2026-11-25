/**
 * CTA marker detection — DOC-FORMAT.md § CTAs.
 *
 * Three formats, all paragraph-level (a CTA marker occupies one or more
 * whole paragraphs, never mid-sentence):
 *   A. [CTA: Button text | /destination/]
 *   B. [CTA_START] ... HEADING:/DESCRIPTION:/BUTTON:/URL:/STYLE: lines ... [CTA_END]
 *   C. [CTA:NAME] or [CTA:NAME:param] — looked up in config/cta-library.json
 *
 * Produces body nodes shaped { type: 'cta', heading, subtitle, buttonText,
 * buttonHref, style, raw }, mapped onto the existing Sanity `cta` object
 * type (sanity/schemas/objects/richBody.ts) in convert/portableText.mjs —
 * no schema change needed, this block already renders on every template.
 */

const INLINE_RE = /^\[CTA:\s*([^|\]]+?)\s*\|\s*([^\]]+?)\s*\]$/i
const PRESET_RE = /^\[CTA:([A-Za-z0-9_]+)(?::([a-zA-Z0-9/_-]+))?\]$/
const START_MARK = '[CTA_START]'
const END_MARK = '[CTA_END]'
const DETAIL_LABELS = {
  HEADING: 'heading',
  DESCRIPTION: 'subtitle',
  BUTTON: 'buttonText',
  URL: 'buttonHref',
  STYLE: 'style',
}

const norm = (t) => String(t || '').trim()

/** Format A: `[CTA: text | url]` on its own line. */
export function matchInlineCta(text) {
  const m = INLINE_RE.exec(norm(text))
  if (!m) return null
  return { type: 'cta', heading: m[1].trim(), subtitle: '', buttonText: 'Learn More', buttonHref: m[2].trim(), style: 'primary', raw: text }
}

/** `[CTA_START]` on its own line. */
export function isCtaBlockStart(text) {
  return norm(text).toUpperCase() === START_MARK
}

/** `[CTA_END]` on its own line. */
export function isCtaBlockEnd(text) {
  return norm(text).toUpperCase() === END_MARK
}

/**
 * Format B body: the lines between [CTA_START] and [CTA_END].
 * Unrecognized lines are reported, never silently dropped.
 */
export function parseDetailedCtaBlock(lines) {
  const node = { type: 'cta', heading: '', subtitle: '', buttonText: '', buttonHref: '', style: 'primary', raw: [START_MARK, ...lines, END_MARK].join('\n') }
  const warnings = []
  const errors = []
  for (const line of lines) {
    const text = norm(line)
    if (!text) continue
    const colon = text.indexOf(':')
    const label = colon > 0 ? text.slice(0, colon).trim().toUpperCase() : ''
    const field = DETAIL_LABELS[label]
    if (!field) {
      warnings.push(`Line "${text.slice(0, 60)}" inside a [CTA_START]…[CTA_END] block is not a recognised field (HEADING/DESCRIPTION/BUTTON/URL/STYLE) and was ignored.`)
      continue
    }
    node[field] = text.slice(colon + 1).trim()
  }
  if (!node.heading) errors.push('A [CTA_START]…[CTA_END] block is missing its required HEADING line.')
  if (!node.buttonHref) errors.push('A [CTA_START]…[CTA_END] block is missing its required URL line.')
  if (!node.buttonText) node.buttonText = 'Learn More'
  return { node, warnings, errors }
}

/** Format C: `[CTA:NAME]` or `[CTA:NAME:param]`, resolved against the CTA library. */
export function matchPresetCta(text, library) {
  const m = PRESET_RE.exec(norm(text))
  if (!m) return null
  const name = m[1].toUpperCase()
  const param = m[2] || ''
  const entry = library[name]
  if (!entry) {
    return { error: `[CTA:${name}] is not a known predefined CTA. Known: ${Object.keys(library).join(', ')}.` }
  }
  if (entry.requiresParam) {
    if (!param) {
      const keys = entry.variants ? Object.keys(entry.variants).join(', ') : ''
      return { error: entry.paramError.replace('{keys}', keys) }
    }
    if (entry.variants) {
      const variant = entry.variants[param.toLowerCase()]
      if (!variant) {
        return { error: `[CTA:${name}:${param}] is not recognised. Known: ${Object.keys(entry.variants).join(', ')}.` }
      }
      return { type: 'cta', heading: variant.heading, subtitle: variant.subtitle || '', buttonText: variant.buttonText, buttonHref: variant.buttonHref, style: 'primary', raw: text }
    }
    if (entry.template) {
      const t = entry.template
      return {
        type: 'cta',
        heading: t.heading.replace('{param}', param),
        subtitle: (t.subtitle || '').replace('{param}', param),
        buttonText: t.buttonText,
        buttonHref: t.buttonHrefTemplate.replace('{param}', param),
        style: 'primary',
        raw: text,
      }
    }
  }
  return { type: 'cta', heading: entry.heading, subtitle: entry.subtitle || '', buttonText: entry.buttonText, buttonHref: entry.buttonHref, style: 'primary', raw: text }
}

/** True if a line looks like it was *trying* to be a CTA marker but matched nothing above. */
export function looksLikeMalformedCta(text) {
  const t = norm(text)
  if (!t.includes('[CTA') && !t.includes('[cta')) return false
  return !INLINE_RE.test(t) && !PRESET_RE.test(t) && !isCtaBlockStart(t) && !isCtaBlockEnd(t)
}

/**
 * Sidebar CTA — the sticky promo card next to the article (distinct from the
 * in-content `[CTA_START]…[CTA_END]` block above). One form only, a block:
 *
 *   [SIDEBAR_CTA_START]
 *   HEADING: Ready to Build Your First Logistics AI Solution?
 *   DESCRIPTION: Let's discuss how AI can improve your logistics operations.
 *   BUTTON: Discuss Your AI Project
 *   URL: /contact-us/
 *   STYLE: primary
 *   [SIDEBAR_CTA_END]
 *
 * Produces { heading, subtext, buttonText, buttonHref, style, raw }, mapped onto
 * the existing `post.sidebarCta` object field (sanity/schemas/documents/post.ts)
 * in sanity/buildPost.mjs — no schema change needed, every template already
 * renders this field. STYLE is accepted (never an "unrecognised field" warning)
 * but — same as the in-content CTA's STYLE — not yet stored or visually
 * differentiated.
 */
const SIDEBAR_START_MARK = '[SIDEBAR_CTA_START]'
const SIDEBAR_END_MARK = '[SIDEBAR_CTA_END]'
const SIDEBAR_DETAIL_LABELS = {
  HEADING: 'heading',
  DESCRIPTION: 'subtext',
  BUTTON: 'buttonText',
  URL: 'buttonHref',
  STYLE: 'style',
}

/** `[SIDEBAR_CTA_START]` on its own line. */
export function isSidebarCtaBlockStart(text) {
  return norm(text).toUpperCase() === SIDEBAR_START_MARK
}

/** `[SIDEBAR_CTA_END]` on its own line. */
export function isSidebarCtaBlockEnd(text) {
  return norm(text).toUpperCase() === SIDEBAR_END_MARK
}

/**
 * The lines between [SIDEBAR_CTA_START] and [SIDEBAR_CTA_END].
 * HEADING, BUTTON and URL are required; DESCRIPTION and STYLE are optional.
 * Unrecognized lines are reported, never silently dropped.
 */
export function parseSidebarCtaBlock(lines) {
  const node = { heading: '', subtext: '', buttonText: '', buttonHref: '', style: 'primary', raw: [SIDEBAR_START_MARK, ...lines, SIDEBAR_END_MARK].join('\n') }
  const warnings = []
  const errors = []
  for (const line of lines) {
    const text = norm(line)
    if (!text) continue
    const colon = text.indexOf(':')
    const label = colon > 0 ? text.slice(0, colon).trim().toUpperCase() : ''
    const field = SIDEBAR_DETAIL_LABELS[label]
    if (!field) {
      warnings.push(`Line "${text.slice(0, 60)}" inside a [SIDEBAR_CTA_START]…[SIDEBAR_CTA_END] block is not a recognised field (HEADING/DESCRIPTION/BUTTON/URL/STYLE) and was ignored.`)
      continue
    }
    node[field] = text.slice(colon + 1).trim()
  }
  if (!node.heading) errors.push('A [SIDEBAR_CTA_START]…[SIDEBAR_CTA_END] block is missing its required HEADING line.')
  if (!node.buttonText) errors.push('A [SIDEBAR_CTA_START]…[SIDEBAR_CTA_END] block is missing its required BUTTON line.')
  if (!node.buttonHref) errors.push('A [SIDEBAR_CTA_START]…[SIDEBAR_CTA_END] block is missing its required URL line.')
  return { node, warnings, errors }
}

/** True if a line looks like it was *trying* to be a Sidebar CTA marker but matched nothing above. */
export function looksLikeMalformedSidebarCta(text) {
  const t = norm(text)
  if (!t.includes('[SIDEBAR_CTA') && !t.includes('[sidebar_cta')) return false
  return !isSidebarCtaBlockStart(t) && !isSidebarCtaBlockEnd(t)
}
