/**
 * Builds the `post` document exactly as the existing schema defines it
 * (same field names and shapes the migration scripts and Studio produce).
 */
import { postDocumentId } from './sanityGateway.mjs'
import { imageField } from '../images/imageProcessor.mjs'
import { countWords } from '../convert/portableText.mjs'
import { newKey } from '../util/misc.mjs'

export function buildPostDocument({ fields, authorId, categoryId, tagIds = [], body, inlineFaq, images, sidebarCta, now = new Date() }) {
  const wordCount = countWords(body)
  const doc = {
    _id: postDocumentId(fields.region, fields.slug),
    _type: 'post',
    title: fields.title,
    slug: { _type: 'slug', current: fields.slug },
    region: fields.region,
    excerpt: fields.excerpt || undefined,
    bannerImage: imageField(images.banner, fields.bannerImage?.alt),
    showcaseImage: imageField(images.showcase, fields.showcaseImage?.alt),
    body,
    primaryCategory: { _type: 'reference', _ref: categoryId },
    tags: tagIds.length ? [...new Set(tagIds)].map((id) => ({ _type: 'reference', _ref: id, _key: newKey() })) : undefined,
    seo: {
      _type: 'seoFields',
      seoTitle: fields.seoTitle,
      seoDescription: fields.seoDescription,
      ...(fields.focusKeyword ? { focusKeyword: fields.focusKeyword } : {}),
      noindex: false,
    },
    author: { _type: 'reference', _ref: authorId },
    articleType: 'BlogPosting',
    inlineFaq: inlineFaq.length ? inlineFaq : undefined,
    publishedAt: fields.publishedAt || now.toISOString(),
    wordCount,
    // Same formula as the migration scripts.
    readingTimeMinutes: Math.max(1, Math.round(wordCount / 220)),
  }
  // "Default" template = field left unset (what every existing default post has).
  if (fields.templateVariant && fields.templateVariant !== 'default') doc.templateVariant = fields.templateVariant
  // No [SIDEBAR_CTA_START]…[SIDEBAR_CTA_END] block in the Doc = field left unset,
  // same as every existing post — the website falls back to its sitewide default.
  if (sidebarCta) {
    doc.sidebarCta = {
      heading: sidebarCta.heading,
      buttonText: sidebarCta.buttonText,
      buttonHref: sidebarCta.buttonHref,
      ...(sidebarCta.subtext ? { subtext: sidebarCta.subtext } : {}),
    }
  }
  for (const k of Object.keys(doc)) if (doc[k] === undefined) delete doc[k]
  return doc
}
