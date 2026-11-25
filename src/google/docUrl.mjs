import { PublisherError } from '../util/misc.mjs'

const ID_RE = /^[A-Za-z0-9_-]{25,100}$/

/**
 * Returns the document ID from a Google Docs URL
 * (https://docs.google.com/document/d/<ID>/edit, /document/u/0/d/<ID>/…).
 * Only docs.google.com over https is accepted; anything else is rejected.
 */
export function extractDocumentId(input) {
  const raw = String(input || '').trim()
  if (!raw) throw new PublisherError('Paste a Google Docs URL.', { code: 'DOC_URL_EMPTY' })
  if (raw.length > 2048) throw new PublisherError('That URL is too long.', { code: 'DOC_URL_INVALID' })

  let url
  try {
    url = new URL(raw)
  } catch {
    throw new PublisherError('That is not a valid URL. Paste the full Google Docs link.', { code: 'DOC_URL_INVALID' })
  }
  if (url.protocol !== 'https:' || url.hostname !== 'docs.google.com') {
    throw new PublisherError('Only https://docs.google.com/document/… links are accepted.', { code: 'DOC_URL_INVALID' })
  }
  const m = url.pathname.match(/^\/document\/(?:u\/\d+\/)?d\/([^/]+)/)
  if (!m || !ID_RE.test(m[1])) {
    throw new PublisherError('Could not find a document ID in that link. Use the link from the browser address bar of the Google Doc.', {
      code: 'DOC_URL_INVALID',
    })
  }
  return m[1]
}

export function canonicalDocUrl(documentId) {
  return `https://docs.google.com/document/d/${documentId}/edit`
}
