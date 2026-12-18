/**
 * Image handling for a parsed post.
 *
 *   probeImages()   import/validate: downloads each image once to prove it is reachable,
 *                   a real image, and under the size limit. Nothing is stored.
 *   processImages() publish: images on keepExternalImageHosts (e.g. Cloudinary) stay external
 *                   (externalImage / `url` field, exactly like migrated posts); every other
 *                   image — and every image embedded in the Google Doc, whose Google link
 *                   expires — is uploaded as a Sanity asset and referenced by asset id.
 * Failures are collected per image and stop publishing; nothing is skipped.
 */
import { PublisherError } from '../util/misc.mjs'

/** Every image the post needs, in document order: body images, then banner, then showcase. */
export function listImages(parts, fields) {
  const items = []
  parts.body.forEach((node, index) => {
    if (node.type !== 'image') return
    items.push({
      role: 'body',
      node,
      label: `Body image ${items.filter((x) => x.role === 'body').length + 1}${node.alt ? ` ("${node.alt.slice(0, 40)}")` : ''}`,
      url: node.source.kind === 'url' ? node.source.url : node.source.contentUri,
      embedded: node.source.kind === 'embedded',
      alt: node.alt,
      index,
    })
  })
  if (fields.bannerImage) items.push({ role: 'banner', label: 'Banner image', url: fields.bannerImage.url, alt: fields.bannerImage.alt, embedded: false })
  if (fields.showcaseImage) items.push({ role: 'showcase', label: 'Showcase image', url: fields.showcaseImage.url, alt: fields.showcaseImage.alt, embedded: false })
  return items
}

export function keepExternal(url, format) {
  try {
    const host = new URL(url).hostname.toLowerCase()
    return format.keepExternalImageHosts.some((h) => host === h || host.endsWith(`.${h}`))
  } catch {
    return false
  }
}

export async function probeImages(items, { fetchImage }) {
  const results = []
  const cache = new Map()
  for (const item of items) {
    if (!item.url) {
      results.push({ item, ok: false, error: item.embedded ? `${item.label}: Google did not return a download link for this embedded image. Re-insert it in the document, or use an "Image: <URL> | Alt: …" line.` : `${item.label}: no URL.` })
      continue
    }
    try {
      if (!cache.has(item.url)) cache.set(item.url, fetchImage(item.url))
      const img = await cache.get(item.url)
      results.push({ item, ok: true, mime: img.mime, bytes: img.bytes, width: img.width, height: img.height })
    } catch (err) {
      results.push({ item, ok: false, error: `${item.label}: ${err.message}` })
    }
  }
  return results
}

/**
 * Returns { bodyImages: Map(node → ref), banner, showcase } where a ref is
 * { kind: 'asset', assetId } or { kind: 'external', url, width, height }.
 * uploadImage(buffer, { filename, contentType }) → assetId.
 */
export async function processImages(items, { fetchImage, uploadImage, format, onProgress }) {
  const bodyImages = new Map()
  const out = { bodyImages, banner: null, showcase: null }
  const errors = []
  const byUrl = new Map() // same URL → one download/upload

  let done = 0
  for (const item of items) {
    try {
      if (!item.url) throw new PublisherError('no URL')
      if (!byUrl.has(item.url)) {
        byUrl.set(
          item.url,
          (async () => {
            const img = await fetchImage(item.url)
            if (!item.embedded && keepExternal(item.url, format)) {
              return { kind: 'external', url: item.url, width: img.width, height: img.height }
            }
            const filename = `${(item.alt || 'blog-image').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'blog-image'}.${img.ext}`
            const assetId = await uploadImage(img.buffer, { filename, contentType: img.mime })
            return { kind: 'asset', assetId, width: img.width, height: img.height }
          })(),
        )
      }
      const ref = await byUrl.get(item.url)
      if (item.role === 'body') bodyImages.set(item.node, ref)
      else out[item.role] = ref
    } catch (err) {
      errors.push(`${item.label}: ${err.message}`)
    }
    done++
    // Awaited: with the Neon store a stage write is a whole-row read-modify-write, so a progress
    // write left running could land after (and undo) the writes that follow. Progress is display
    // only, so a failed progress write never fails the images.
    try {
      await onProgress?.(`${done}/${items.length} images processed`)
    } catch {
      // ignore
    }
  }
  return { ...out, errors }
}

/** Banner/showcase field value in the post schema shape ({ asset } upload or { url } external). */
export function imageField(ref, alt) {
  if (!ref) return undefined
  if (ref.kind === 'asset') return { asset: { _type: 'image', asset: { _type: 'reference', _ref: ref.assetId } }, alt }
  return { url: ref.url, alt }
}
