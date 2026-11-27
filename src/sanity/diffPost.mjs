/**
 * Field-level diff between an existing published `post` document and a
 * freshly re-imported/analysed one (the `analyzeDocument` result) — shown in
 * the Re-update preview so the author can see exactly what will change
 * before confirming. Pure/no I/O so it is unit-testable on its own.
 */
function row(field, label, before, after) {
  const nb = before === undefined ? null : before
  const na = after === undefined ? null : after
  return { field, label, before: nb, after: na, changed: nb !== na }
}

export function diffPost(existing, analyzed) {
  const f = analyzed.fields
  const newCtaCount = analyzed.parts.body.filter((n) => n.type === 'cta').length
  const existingTagRefs = [...(existing.tags || [])].map((t) => t._ref).sort().join(',')
  const newTagRefs = [...(analyzed.tagIds || [])].sort().join(',')

  const rows = [
    row('title', 'Title', existing.title, f.title),
    // Allowed to change (unlike slug): applyReupdate moves the post to a new Sanity document ID
    // and a new URL when this changes — see regionChangeRedirectRule in parse/meta.mjs.
    row('region', 'Region', existing.region ?? null, f.region),
    row('excerpt', 'Excerpt', existing.excerpt ?? null, f.excerpt || null),
    row('seoTitle', 'SEO Title', existing.seo?.seoTitle ?? null, f.seoTitle),
    row('seoDescription', 'SEO Description', existing.seo?.seoDescription ?? null, f.seoDescription),
    row('focusKeyword', 'Focus Keyword', existing.seo?.focusKeyword ?? null, f.focusKeyword || null),
    row('bannerImageAlt', 'Banner Image Alt', existing.bannerImage?.alt ?? null, f.bannerImage?.alt ?? null),
    row('bannerImageUrl', 'Banner Image URL', existing.bannerImage?.url ?? null, f.bannerImage?.url ?? null),
    row('showcaseImageAlt', 'Showcase Image Alt', existing.showcaseImage?.alt ?? null, f.showcaseImage?.alt ?? null),
    row('showcaseImageUrl', 'Showcase Image URL', existing.showcaseImage?.url ?? null, f.showcaseImage?.url ?? null),
    row('bodyBlockCount', 'Body blocks', existing.body?.length ?? 0, analyzed.parts.body.length),
    row('ctaCount', 'In-content CTAs', (existing.body || []).filter((b) => b._type === 'cta').length, newCtaCount),
    row('sidebarCtaHeading', 'Sidebar CTA heading', existing.sidebarCta?.heading ?? null, analyzed.parts.sidebarCta?.heading ?? null),
    row('sidebarCtaButtonHref', 'Sidebar CTA URL', existing.sidebarCta?.buttonHref ?? null, analyzed.parts.sidebarCta?.buttonHref ?? null),
    row('faqCount', 'FAQs', existing.inlineFaq?.length ?? 0, analyzed.preview.faqCount),
    row('category', 'Category', existing.primaryCategory?._ref ?? null, analyzed.categoryId),
    row('author', 'Author', existing.author?._ref ?? null, analyzed.authorId),
    row('tags', 'Tags', existingTagRefs || null, newTagRefs || null),
    // A Doc without a Template line keeps whatever template the post already has.
    row('templateVariant', 'Template', existing.templateVariant ?? 'default', f.templateFromDoc === false ? existing.templateVariant ?? 'default' : f.templateVariant || 'default'),
  ]
  return { rows, changedCount: rows.filter((r) => r.changed).length }
}
