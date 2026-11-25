/**
 * Content validation. `errors` block publishing; `warnings` are shown in the
 * preview but do not block. Limits mirror the Studio rules in
 * sanity/schemas/documents/post.ts and objects/seoFields.ts.
 */
import { SLUG_RE } from './parse/meta.mjs'
import { runsText } from './parse/extract.mjs'

export function validateDraft(fields, parts, format) {
  const errors = []
  const warnings = []
  const label = (f) => format.metadataLabels[f][0]

  if (!fields.title) errors.push(`${label('title')} is missing.`)
  else if (fields.title.length > 120) errors.push(`Title is ${fields.title.length} characters; the maximum is 120.`)

  if (!fields.slug) errors.push(`${label('slug')} is missing.`)
  else if (!SLUG_RE.test(fields.slug)) errors.push(`Slug "${fields.slug}" is not valid.`)

  if (!fields.seoTitle) errors.push(`${label('seoTitle')} is missing.`)
  else if (fields.seoTitle.length > 70) warnings.push(`SEO title is ${fields.seoTitle.length} characters; over 60 may be cut off in Google.`)
  else if (fields.seoTitle.length > 60) warnings.push(`SEO title is ${fields.seoTitle.length} characters; aim for 30–60.`)

  if (!fields.seoDescription) errors.push(`${label('seoDescription')} is missing.`)
  else if (fields.seoDescription.length > 160) warnings.push(`SEO description is ${fields.seoDescription.length} characters; aim for 110–160.`)
  else if (fields.seoDescription.length < 70) warnings.push(`SEO description is only ${fields.seoDescription.length} characters; aim for 110–160.`)

  if (fields.excerpt.length > 220) errors.push(`Excerpt is ${fields.excerpt.length} characters; the maximum is 220.`)

  if (!fields.authorName) errors.push(`${label('author')} is missing.`)
  if (!fields.categoryName) errors.push(`${label('category')} is missing.`)

  if (!fields.bannerImage) errors.push(`${label('bannerImageUrl')} is missing (the hero image at the top of the post).`)
  else if (!fields.bannerImage.alt) errors.push(`${label('bannerImageAlt')} is missing.`)
  if (fields.showcaseImage && !fields.showcaseImage.alt) errors.push(`${label('showcaseImageAlt')} is missing.`)

  const blocks = parts.body.filter((n) => n.type === 'block')
  if (!blocks.some((b) => runsText(b.runs).trim())) errors.push('The article body is empty.')
  const h2 = blocks.filter((b) => b.style === 'h2')
  if (!h2.length) warnings.push('The article has no Heading 2 sections, so the table of contents will be empty.')
  const firstH2 = parts.body.findIndex((n) => n.type === 'block' && n.style === 'h2')
  const firstH3 = parts.body.findIndex((n) => n.type === 'block' && n.style === 'h3')
  if (firstH3 >= 0 && (firstH2 < 0 || firstH3 < firstH2)) warnings.push('A Heading 3 appears before the first Heading 2.')

  parts.body.forEach((n) => {
    if (n.type === 'image' && !n.alt) {
      errors.push(
        n.source.kind === 'embedded'
          ? 'An image embedded in the document has no alt text. In Google Docs: right-click the image → Alt text, then import again.'
          : `Image ${n.source.url.slice(0, 80)} has no alt text. Add "| Alt: …" to its Image line.`,
      )
    }
    if (n.type === 'table' && !n.headers.some(Boolean)) errors.push('A table has an empty first row. The first row is used as the column headers.')
  })

  if (parts.faqs.length === 1) warnings.push('Only one FAQ found; Google needs 2 or more for FAQ rich results.')

  const words = blocks.map((b) => runsText(b.runs)).join(' ').split(/\s+/).filter(Boolean).length
  if (words && words < 300) warnings.push(`The article is only ${words} words.`)

  return { errors, warnings, wordCount: words }
}
