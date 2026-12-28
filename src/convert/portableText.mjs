/**
 * Parsed blog nodes → Portable Text matching the existing schema exactly:
 *   body       → `richBody`   (block styles normal/h2/h3/h4/blockquote, lists bullet/number,
 *                              decorators strong/em/underline/strike-through/code,
 *                              annotations link/internalLink, image, externalImage, contentTable)
 *   inlineFaq  → `faqItem[]`  (answer is `linkableText`: normal style, strong/em, link/internalLink)
 * No new block types are introduced.
 */
import { newKey } from '../util/misc.mjs'

const BODY_DECORATORS = ['strong', 'em', 'underline', 'strike-through', 'code']
const LINKABLE_DECORATORS = ['strong', 'em']

// ── Links ────────────────────────────────────────────────────────────────────

/**
 * Classifies a link target.
 *   { kind: 'post', region, slug, href }            site blog post (may become internalLink)
 *   { kind: 'site', href, exists? }                 other page on the site (absolute, followed, same tab)
 *                                                    `exists` is only set when `siteRoutes` is given —
 *                                                    see loadSiteRoutes() in ../siteRoutes.mjs. Without
 *                                                    it, destination-existence is simply not checked
 *                                                    (today's behaviour, unchanged).
 *   { kind: 'external', href }
 *   { kind: 'invalid', href }
 */
export function classifyHref(rawHref, format, siteRoutes = null) {
  const href = String(rawHref || '').trim()
  if (/^(mailto|tel):/i.test(href)) return { kind: 'external', href }
  // Protocol-relative ("//host/…", and "/\host/…", which browsers read the same way) would pass
  // the leading-"/" site check below, yet CTA buttons publish the raw href — a link to another
  // host. Only http(s), mailto/tel and real relative paths are accepted.
  if (/^[\\/]{2}/.test(href)) return { kind: 'invalid', href }
  let url
  try {
    url = new URL(href, format.siteOrigin)
  } catch {
    return { kind: 'invalid', href }
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { kind: 'invalid', href }
  const isSite = href.startsWith('/') || format.siteHosts.includes(url.hostname.toLowerCase())
  if (!isSite) return { kind: 'external', href: url.href }
  const abs = `${format.siteOrigin}${url.pathname}${url.search}${url.hash}`
  const m = url.pathname.match(/^\/(?:(us|hvac|nemt|home-services)\/)?blog\/([a-z0-9-]+)\/?$/)
  if (m && m[2] !== 'category' && m[2] !== 'page') return { kind: 'post', region: m[1] || 'global', slug: m[2], href: abs }
  const result = { kind: 'site', href: abs }
  if (siteRoutes) {
    const pathname = url.pathname.endsWith('/') ? url.pathname : `${url.pathname}/`
    result.exists = siteRoutes.has(pathname)
  }
  return result
}

export function collectHrefs(parts) {
  const hrefs = new Set()
  const fromRuns = (runs) => runs.forEach((r) => r.link && hrefs.add(r.link))
  for (const node of parts.body) {
    if (node.type === 'block') fromRuns(node.runs)
    if (node.type === 'table') node.rows.forEach((row) => row.forEach((cell) => cell.forEach(fromRuns)))
    if (node.type === 'cta' && node.buttonHref) hrefs.add(node.buttonHref)
  }
  for (const f of parts.faqs) f.answer.forEach(fromRuns)
  if (parts.sidebarCta?.buttonHref) hrefs.add(parts.sidebarCta.buttonHref)
  return [...hrefs]
}

/**
 * href → markDef template (without _key). Blog posts that exist in Sanity become
 * `internalLink` references (the existing "broken-link-proof" annotation).
 * `findPostId(region, slug)` returns a published post _id or null.
 * `siteRoutes`: optional Set of real site pathnames (see ../siteRoutes.mjs).
 * When given, a same-site link to a page that is not a known Sanity post AND
 * not in this set is reported as a broken-link error instead of being
 * trusted blindly.
 */
export async function buildLinkMap(hrefs, format, findPostId, siteRoutes = null) {
  const map = new Map()
  const errors = []
  for (const href of hrefs) {
    const c = classifyHref(href, format, siteRoutes)
    if (c.kind === 'invalid') {
      errors.push(`Link "${href}" is not a valid web address.`)
      continue
    }
    if (c.kind === 'post') {
      const id = findPostId ? await findPostId(c.region, c.slug) : null
      if (id) {
        map.set(href, { _type: 'internalLink', reference: { _type: 'reference', _ref: id } })
        continue
      }
      // A /blog/<slug>/-shaped URL whose post does not exist: same existence
      // concern as any other internal link, so fall through to the generic
      // site-link path below rather than silently treating it as external.
    }
    if (c.kind === 'site' && c.exists === false) {
      errors.push(`Internal link "${c.href}" does not match any known page on the site. Check the URL or add the page to the sitemap first.`)
    }
    if (c.kind === 'external') {
      map.set(href, { _type: 'link', href: c.href, noFollow: format.externalLinks.noFollow, openInNewTab: format.externalLinks.openInNewTab })
    } else {
      map.set(href, { _type: 'link', href: c.href, noFollow: false, openInNewTab: false })
    }
  }
  return { map, errors }
}

// ── Spans ────────────────────────────────────────────────────────────────────

function decoratorsOf(run) {
  const d = []
  if (run.bold) d.push('strong')
  if (run.italic) d.push('em')
  if (run.underline) d.push('underline')
  if (run.strike) d.push('strike-through')
  if (run.code) d.push('code')
  return d
}

/**
 * Runs → { children, markDefs }. Adjacent runs with the same formatting merge;
 * one markDef is created per contiguous link. Decorators outside `allowed` are
 * reported through `onDropped` (e.g. underline inside an FAQ answer).
 */
export function runsToSpans(runs, { linkMap, allowed = BODY_DECORATORS, onDropped } = {}) {
  const cleaned = runs.map((r) => ({ ...r, text: r.text.replace(/\u000b/g, '\n') })).filter((r) => r.text.length)
  // Trim the paragraph's trailing newline and outer whitespace.
  while (cleaned.length && !cleaned[cleaned.length - 1].text.trim()) cleaned.pop()
  while (cleaned.length && !cleaned[0].text.trim()) cleaned.shift()
  if (cleaned.length) {
    const last = cleaned[cleaned.length - 1]
    last.text = last.text.replace(/\s+$/, '')
    cleaned[0].text = cleaned[0].text.replace(/^\s+/, '')
  }

  const children = []
  const markDefs = []
  let lastLink = null
  let lastLinkKey = null
  for (const run of cleaned) {
    if (!run.text) continue
    let decorators = decoratorsOf(run)
    const dropped = decorators.filter((d) => !allowed.includes(d))
    if (dropped.length && onDropped) onDropped(dropped)
    decorators = decorators.filter((d) => allowed.includes(d))

    const marks = [...decorators]
    if (run.link && linkMap?.has(run.link)) {
      if (run.link !== lastLink) {
        lastLinkKey = newKey()
        markDefs.push({ _key: lastLinkKey, ...linkMap.get(run.link) })
        lastLink = run.link
      }
      marks.push(lastLinkKey)
    } else {
      lastLink = null
    }

    const prev = children[children.length - 1]
    if (prev && prev.marks.join('|') === marks.join('|')) prev.text += run.text
    else children.push({ _type: 'span', _key: newKey(), text: run.text, marks })
  }
  if (!children.length) children.push({ _type: 'span', _key: newKey(), text: '', marks: [] })
  return { children, markDefs }
}

function block(runs, { style = 'normal', list, linkMap, allowed, onDropped } = {}) {
  const { children, markDefs } = runsToSpans(runs, { linkMap, allowed, onDropped })
  const b = { _type: 'block', _key: newKey(), style, markDefs, children }
  if (list) {
    b.listItem = list.type
    b.level = list.level
  }
  return b
}

/** Plain paragraphs → `linkableText` (FAQ answers, table cells). */
export function toLinkableText(paragraphs, { linkMap, onDropped } = {}) {
  return paragraphs.map((runs) => block(runs, { linkMap, allowed: LINKABLE_DECORATORS, onDropped }))
}

// ── Document ─────────────────────────────────────────────────────────────────

/**
 * images: Map(node → { kind: 'asset', assetId } | { kind: 'external', url, width, height })
 * Returns { body, inlineFaq, warnings, errors }.
 */
export function toPortableText(parts, { linkMap = new Map(), images = new Map() } = {}) {
  const warnings = new Set()
  const errors = []
  const onDropped = (names) => warnings.add(`Formatting not supported in FAQ answers and table cells was removed: ${names.join(', ')}.`)

  const body = []
  for (const node of parts.body) {
    if (node.type === 'block') {
      const b = block(node.runs, { style: node.style, list: node.list, linkMap })
      if (b.children.length === 1 && !b.children[0].text) continue // empty paragraph
      body.push(b)
    } else if (node.type === 'image') {
      const img = images.get(node)
      if (!img) {
        errors.push(`Image "${node.alt || node.source.url || 'embedded image'}" was not processed.`)
        continue
      }
      if (img.kind === 'asset') {
        const out = { _type: 'image', _key: newKey(), asset: { _type: 'reference', _ref: img.assetId }, alt: node.alt }
        if (node.caption) out.caption = node.caption
        body.push(out)
      } else {
        const out = { _type: 'externalImage', _key: newKey(), url: img.url, alt: node.alt }
        if (node.caption) out.caption = node.caption
        if (img.width) out.width = img.width
        if (img.height) out.height = img.height
        body.push(out)
      }
    } else if (node.type === 'cta') {
      // Maps onto the existing `cta` object (sanity/schemas/objects/richBody.ts)
      // — already rendered on every blog template, no schema change needed.
      body.push({
        _type: 'cta',
        _key: newKey(),
        title: node.heading,
        subtitle: node.subtitle || undefined,
        buttonText: node.buttonText || 'Learn More',
        useContactModal: false,
        buttonHref: node.buttonHref,
      })
    } else if (node.type === 'table') {
      body.push({
        _type: 'contentTable',
        _key: newKey(),
        headers: node.headers,
        rows: node.rows.map((cells) => ({
          _type: 'tableRow',
          _key: newKey(),
          cells: cells.map((paras) => ({ _type: 'tableCell', _key: newKey(), content: toLinkableText(paras, { linkMap, onDropped }) })),
        })),
      })
    }
  }

  const inlineFaq = parts.faqs.map((f) => ({
    _type: 'faqItem',
    _key: newKey(),
    question: f.question,
    answer: toLinkableText(f.answer, { linkMap, onDropped }),
  }))

  return { body, inlineFaq, warnings: [...warnings], errors }
}

/** Word count of the converted body (stored like the build-time field). */
export function countWords(body) {
  let words = 0
  for (const b of body) {
    if (b._type === 'block') words += b.children.map((c) => c.text).join(' ').split(/\s+/).filter(Boolean).length
  }
  return words
}
