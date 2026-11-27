/**
 * Raw metadata strings → normalized post fields. Ambiguous values (region,
 * template, slug) are reported as errors, never guessed, so a URL is never
 * published somewhere the writer did not intend.
 */

/** Same slugify as the Studio's post.slug field (sanity/schemas/documents/post.ts). */
export function slugify(input) {
  return String(input || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 96)
}

export const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

// Mirrors REGION_BLOG_BASE in sanity/schemas/documents/post.ts — every region but
// 'global' gets its own path segment; 'global' (and anything unrecognised) is the site root.
const REGION_BLOG_PATH = { us: '/us/blog/', hvac: '/hvac/blog/', nemt: '/nemt/blog/', 'home-services': '/home-services/blog/' }

/** Public URL for a post; mirrors the Studio preview and the site routes. */
export function postUrl(siteOrigin, region, slug) {
  const origin = String(siteOrigin).replace(/\/+$/, '')
  return `${origin}${REGION_BLOG_PATH[region] || '/blog/'}${slug}/`
}

/**
 * The exact Apache .htaccess RewriteRule to redirect a post's old URL to its new one after a
 * Re-update changes its region — same convention already used by hand in the website's
 * public/.htaccess (see its "US blog posts moved to global" block). This tool never writes to
 * the website repo; it only hands back the line for a human to paste in there.
 */
export function regionChangeRedirectRule(siteOrigin, oldRegion, newRegion, slug) {
  const origin = String(siteOrigin).replace(/\/+$/, '')
  const oldPath = (REGION_BLOG_PATH[oldRegion] || '/blog/').slice(1)
  const newPath = REGION_BLOG_PATH[newRegion] || '/blog/'
  return `RewriteRule ^${oldPath}${slug}/?$ ${origin}${newPath}${slug}/ [R=301,L]`
}

function pickAlias(value, aliases) {
  const v = String(value || '').trim().toLowerCase()
  for (const [key, list] of Object.entries(aliases)) {
    if (list.some((a) => a.toLowerCase() === v)) return key
  }
  return null
}

export function normalizeMeta(parsed, format) {
  const { meta, metaLinks } = parsed
  const errors = []
  const warnings = []
  const label = (field) => format.metadataLabels[field][0]

  // Slug: accept a bare slug or a full/relative post URL; take the last path segment.
  let slug = String(meta.slug || '').trim()
  if (slug) {
    if (/[/]/.test(slug)) {
      const segs = slug.replace(/^https?:\/\/[^/]+/i, '').split('/').filter(Boolean)
      slug = segs[segs.length - 1] || ''
    }
    slug = slug.toLowerCase()
    if (!SLUG_RE.test(slug)) {
      errors.push(`Slug "${meta.slug}" is not valid. Use lowercase letters, numbers and single hyphens, e.g. "${slugify(meta.slug) || 'my-blog-post'}".`)
    } else if (slug.length > 96) {
      errors.push('Slug is longer than 96 characters.')
    }
  } else if (parsed.title) {
    slug = slugify(parsed.title)
    warnings.push(`No ${label('slug')} given; generated "${slug}" from the title. Add a ${label('slug')} line to control the URL.`)
  }

  let region = null
  if (!meta.region) errors.push(`${label('region')} is missing. Add "${label('region')}: Global" or "${label('region')}: US".`)
  else {
    region = pickAlias(meta.region, format.regionAliases)
    if (!region) errors.push(`${label('region')} "${meta.region}" is not recognised. Use Global, US, HVAC, NEMT or Home Services.`)
  }

  // No Template line = the existing default behaviour (field left unset in Sanity).
  // templateFromDoc records whether the Doc chose one, so Re-update never resets a
  // template that was set in Studio for a Doc that has no Template line.
  let templateVariant = 'default'
  const templateFromDoc = Boolean(String(meta.templateVariant || '').trim())
  if (templateFromDoc) {
    templateVariant = pickAlias(meta.templateVariant, format.templateAliases)
    if (!templateVariant) {
      const valid = Object.entries(format.templateAliases)
        .map(([key, aliases]) => `${format.templateLabels?.[key] || key} ("${key}"${aliases.filter((a) => a !== key).length ? `, or ${aliases.filter((a) => a !== key).map((a) => `"${a}"`).join(', ')}` : ''})`)
        .join('; ')
      errors.push(`${label('templateVariant')} "${meta.templateVariant}" is not a known blog template, so this blog cannot be published. Valid values: ${valid}. Or delete the ${label('templateVariant')} line to use the default template.`)
    }
  }

  let publishedAt = null
  if (meta.publishedAt) {
    const d = new Date(meta.publishedAt)
    if (Number.isNaN(d.getTime())) errors.push(`${label('publishedAt')} "${meta.publishedAt}" is not a date. Use YYYY-MM-DD.`)
    else publishedAt = d.toISOString()
  }

  const image = (urlField, altField) => {
    const url = (metaLinks[urlField] || meta[urlField] || '').trim()
    return url ? { url, alt: (meta[altField] || '').trim() } : null
  }
  const bannerImage = image('bannerImageUrl', 'bannerImageAlt')
  let showcaseImage = image('showcaseImageUrl', 'showcaseImageAlt')
  if (!showcaseImage && bannerImage) {
    showcaseImage = { ...bannerImage }
    warnings.push(`No ${label('showcaseImageUrl')}; the banner image is used on blog listing cards too.`)
  }

  let excerpt = (meta.excerpt || '').trim()
  if (!excerpt && meta.seoDescription) {
    excerpt = meta.seoDescription.trim()
    warnings.push(`No ${label('excerpt')}; the SEO description is used for listings.`)
  }

  return {
    fields: {
      title: parsed.title,
      slug,
      region,
      seoTitle: (meta.seoTitle || '').trim(),
      seoDescription: (meta.seoDescription || '').trim(),
      excerpt,
      authorName: (meta.author || '').trim(),
      categoryName: (meta.category || '').trim(),
      tagNames: (meta.tags || '').split(',').map((t) => t.trim()).filter(Boolean),
      templateVariant,
      templateFromDoc,
      bannerImage,
      showcaseImage,
      focusKeyword: (meta.focusKeyword || '').trim(),
      publishedAt,
    },
    errors,
    warnings,
  }
}
