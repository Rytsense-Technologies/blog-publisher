/**
 * Inverse of toPortableText() (./portableText.mjs): a full Sanity `post` document → a "doc
 * plan" that src/google/docWriter.mjs turns into a real Google Doc matching DOC-FORMAT.md
 * exactly, so the regenerated Doc round-trips through blogDoc.mjs identically to a hand-written
 * one (re-update, forever after, just works).
 *
 * The real schema (sanity/schemas/objects/richBody.ts in the website repo) allows several block
 * types this tool's own writer never produces (codeBlock, callout, videoEmbed, and the
 * checklist-v2/rcm-v3 template blocks tldr/stepsList/ctaBand/pullQuote/quickAnswer/metricGrid) —
 * real production data uses some of these (tldr, ctaBand, quickAnswer, confirmed via a read-only
 * survey). There is no Doc grammar for them (DOC-FORMAT.md never documented one), so they are
 * never silently dropped: each is recorded in `unsupported` AND written into the body as a
 * visible flagged paragraph carrying whatever plain text could be recovered from it, so a human
 * reviewing the regenerated Doc can manually recreate it in Sanity Studio.
 */
import { postUrl } from '../parse/meta.mjs'

export const REGION_DISPLAY = { global: 'Global', us: 'US', hvac: 'HVAC', nemt: 'NEMT', 'home-services': 'Home Services' }
const STYLE_LEVEL = { h2: 2, h3: 3, h4: 4 }

/** Best-effort plain text recovered from a block type this converter doesn't know how to map. */
function summarizeUnknown(node) {
  const bits = []
  for (const [k, v] of Object.entries(node)) {
    if (k.startsWith('_')) continue
    if (typeof v === 'string' && v.trim()) bits.push(v.trim())
    else if (Array.isArray(v)) {
      for (const item of v) {
        if (typeof item === 'string' && item.trim()) bits.push(item.trim())
        else if (item && typeof item === 'object') {
          for (const vv of Object.values(item)) if (typeof vv === 'string' && vv.trim()) bits.push(vv.trim())
        }
      }
    }
  }
  return bits.join(' / ')
}

function runsFromBlock(block, linkHref) {
  const byKey = new Map((block.markDefs || []).map((d) => [d._key, d]))
  return (block.children || []).map((span) => {
    const marks = span.marks || []
    const run = { text: span.text || '' }
    if (marks.includes('strong')) run.bold = true
    if (marks.includes('em')) run.italic = true
    if (marks.includes('underline')) run.underline = true
    if (marks.includes('strike-through')) run.strike = true
    if (marks.includes('code')) run.code = true
    const defKey = marks.find((m) => byKey.has(m))
    if (defKey) {
      const href = linkHref(byKey.get(defKey))
      if (href) run.link = href
    }
    return run
  })
}

function collectInternalLinkRefs(blocks, into) {
  for (const b of blocks || []) {
    if (b._type !== 'block') continue
    for (const d of b.markDefs || []) if (d._type === 'internalLink' && d.reference?._ref) into.add(d.reference._ref)
  }
}

async function resolveImageUrl(sanity, field) {
  if (!field) return { url: '', alt: '' }
  if (field.url) return { url: field.url, alt: field.alt || '' }
  const ref = field.asset?.asset?._ref
  return { url: (ref && (await sanity.getAssetUrl(ref))) || '', alt: field.alt || '' }
}

/**
 * post: the full document from sanity.getFullPost(id).
 * Returns { metadata, body, faqs, sidebarCta, unsupported }.
 */
export async function buildDocPlan(post, { sanity, siteOrigin, authorName = '', categoryName = '', tagNames = [] }) {
  const unsupported = []

  // Pass 1: every internalLink reference anywhere in the document, resolved once.
  const refs = new Set()
  for (const node of post.body || []) {
    if (node._type === 'block') collectInternalLinkRefs([node], refs)
    if (node._type === 'contentTable') for (const row of node.rows || []) for (const cell of row.cells || []) collectInternalLinkRefs(cell.content, refs)
  }
  for (const f of post.inlineFaq || []) collectInternalLinkRefs(f.answer, refs)
  const hrefByRef = new Map()
  for (const ref of refs) {
    const r = await sanity.getPostRef(ref)
    if (r?.region && r?.slug) hrefByRef.set(ref, postUrl(siteOrigin, r.region, r.slug))
  }
  const linkHref = (markDef) => {
    if (!markDef) return null
    if (markDef._type === 'link') return markDef.href || null
    if (markDef._type === 'internalLink') return hrefByRef.get(markDef.reference?._ref) || null
    return null
  }

  // Pass 2: body, in document order.
  const body = []
  for (const node of post.body || []) {
    if (node._type === 'block') {
      const runs = runsFromBlock(node, linkHref)
      if (node.listItem) body.push({ kind: 'list', ordered: node.listItem === 'number', level: node.level || 1, runs })
      else if (STYLE_LEVEL[node.style]) body.push({ kind: 'heading', level: STYLE_LEVEL[node.style], runs })
      // 'normal' and legacy 'blockquote' styles both become plain paragraphs — the Doc format has
      // no way to author a blockquote (DOC-FORMAT.md never documented one); the text itself is
      // still kept, only the visual styling is not.
      else body.push({ kind: 'paragraph', runs })
    } else if (node._type === 'image') {
      const { url, alt } = await resolveImageUrl(sanity, { asset: { asset: node.asset }, alt: node.alt })
      body.push({ kind: 'image', url, alt, caption: node.caption || '' })
    } else if (node._type === 'externalImage') {
      body.push({ kind: 'image', url: node.url || '', alt: node.alt || '', caption: node.caption || '' })
    } else if (node._type === 'cta') {
      body.push({ kind: 'cta', heading: node.title || '', description: node.subtitle || '', buttonText: node.buttonText || 'Learn More', url: node.buttonHref || '' })
    } else if (node._type === 'contentTable') {
      const rows = []
      for (const row of node.rows || []) {
        rows.push((row.cells || []).map((cell) => (cell.content || []).map((p) => runsFromBlock(p, linkHref))))
      }
      body.push({ kind: 'table', headers: node.headers || [], rows })
    } else {
      unsupported.push({ type: node._type, key: node._key })
      const detail = summarizeUnknown(node)
      const text = `[UNSUPPORTED BLOCK: ${node._type} — recreate manually in Sanity Studio.${detail ? ` Recovered text: ${detail}` : ''}]`
      body.push({ kind: 'paragraph', runs: [{ text }] })
    }
  }

  const faqs = (post.inlineFaq || []).map((f) => ({
    question: f.question || '',
    answer: (f.answer || []).map((p) => runsFromBlock(p, linkHref)),
  }))

  const sidebarCta = post.sidebarCta
    ? { heading: post.sidebarCta.heading || '', description: post.sidebarCta.subtext || '', buttonText: post.sidebarCta.buttonText || '', url: post.sidebarCta.buttonHref || '' }
    : null

  const banner = await resolveImageUrl(sanity, post.bannerImage)
  const showcase = post.showcaseImage ? await resolveImageUrl(sanity, post.showcaseImage) : null

  const metadata = {
    title: post.title || '',
    slug: post.slug?.current || '',
    region: post.region || '',
    seoTitle: post.seo?.seoTitle || '',
    seoDescription: post.seo?.seoDescription || '',
    excerpt: post.excerpt || '',
    author: authorName || '',
    category: categoryName || '',
    tags: (tagNames || []).join(', '),
    templateVariant: post.templateVariant || 'default',
    bannerImageUrl: banner.url,
    bannerImageAlt: banner.alt,
    showcaseImageUrl: showcase?.url || '',
    showcaseImageAlt: showcase?.alt || '',
    focusKeyword: post.seo?.focusKeyword || '',
    publishedAt: post.publishedAt ? String(post.publishedAt).slice(0, 10) : '',
  }

  return { metadata, body, faqs, sidebarCta, unsupported }
}
