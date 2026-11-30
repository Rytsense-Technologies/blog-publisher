/**
 * Google Docs API (v1) + Drive API (v3) client using a service account. No googleapis
 * dependency: the OAuth JWT-bearer flow is a signed RS256 JWT exchanged for
 * an access token. Runs server-side only.
 *
 * Scope is read+write (not just documents.readonly) so this client can also create and fill in
 * new Docs for the Sanity-import feature (src/jobs/sanityImport.mjs) — existing read-only
 * getDocument() callers are unaffected, a broader scope still permits reads.
 */
import crypto from 'node:crypto'
import { PublisherError } from '../util/misc.mjs'

const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const SCOPE = 'https://www.googleapis.com/auth/documents https://www.googleapis.com/auth/drive.file'
const DOCS_API = 'https://docs.googleapis.com/v1/documents/'
const DRIVE_FILES_API = 'https://www.googleapis.com/drive/v3/files'

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')

export function buildServiceAccountJwt({ clientEmail, privateKey }, nowSeconds = Math.floor(Date.now() / 1000)) {
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const claims = b64url(
    JSON.stringify({ iss: clientEmail, scope: SCOPE, aud: TOKEN_URL, iat: nowSeconds, exp: nowSeconds + 3600 }),
  )
  const signature = crypto.sign('RSA-SHA256', Buffer.from(`${header}.${claims}`), privateKey)
  return `${header}.${claims}.${b64url(signature)}`
}

export function createDocsClient({ clientEmail, privateKey, sharedDriveId } = {}, { fetchImpl = fetch } = {}) {
  let cached = null // { token, expiresAt }

  async function accessToken() {
    if (!clientEmail || !privateKey) {
      throw new PublisherError(
        'Google access is not configured. Set GOOGLE_SERVICE_ACCOUNT_EMAIL and GOOGLE_PRIVATE_KEY in tools/blog-publisher/.env.',
        { code: 'GOOGLE_NOT_CONFIGURED', status: 503 },
      )
    }
    if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token
    let assertion
    try {
      assertion = buildServiceAccountJwt({ clientEmail, privateKey })
    } catch {
      throw new PublisherError('GOOGLE_PRIVATE_KEY could not be read. Paste the private_key value from the service-account JSON.', {
        code: 'GOOGLE_KEY_INVALID',
        status: 503,
      })
    }
    const res = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
    })
    if (!res.ok) {
      throw new PublisherError(`Google sign-in failed (HTTP ${res.status}). Check the service-account email and key.`, {
        code: 'GOOGLE_AUTH_FAILED',
        status: 502,
        recoverable: true,
      })
    }
    const json = await res.json()
    cached = { token: json.access_token, expiresAt: Date.now() + (json.expires_in || 3600) * 1000 }
    return cached.token
  }

  async function getDocument(documentId) {
    const token = await accessToken()
    const res = await fetchImpl(`${DOCS_API}${encodeURIComponent(documentId)}`, {
      headers: { authorization: `Bearer ${token}` },
    })
    if (res.status === 403 || res.status === 404) {
      throw new PublisherError(
        `The publisher cannot open this document (HTTP ${res.status}). Share the Google Doc with ${clientEmail} as a Viewer, then try again.`,
        { code: 'DOC_NOT_ACCESSIBLE', status: 400 },
      )
    }
    if (!res.ok) {
      throw new PublisherError(`Google Docs API returned HTTP ${res.status}. Try again in a minute.`, {
        code: 'DOC_FETCH_FAILED',
        status: 502,
        recoverable: true,
      })
    }
    return res.json()
  }

  /**
   * Creates a new, empty Google Doc inside the configured Shared Drive (service accounts have
   * no Drive storage quota of their own — a file created without a Shared Drive parent fails
   * with a storage-quota error). Returns the new document's id (same id space as getDocument's
   * documentId — Drive file id === Docs document id for a Google Doc).
   */
  async function createDocument({ title }) {
    if (!sharedDriveId) {
      throw new PublisherError(
        'GOOGLE_SHARED_DRIVE_ID is not set. Create a Shared Drive, share it with ' +
          `${clientEmail || 'the service account'} as Content Manager, then set GOOGLE_SHARED_DRIVE_ID in tools/blog-publisher/.env.`,
        { code: 'DRIVE_NOT_CONFIGURED', status: 503 },
      )
    }
    const token = await accessToken()
    const res = await fetchImpl(`${DRIVE_FILES_API}?supportsAllDrives=true`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: title, mimeType: 'application/vnd.google-apps.document', parents: [sharedDriveId] }),
    })
    if (!res.ok) {
      throw new PublisherError(`Could not create the Google Doc (HTTP ${res.status}). Check GOOGLE_SHARED_DRIVE_ID and that the service account is a Content Manager on it.`, {
        code: 'DOC_CREATE_FAILED',
        status: 502,
        recoverable: true,
      })
    }
    const json = await res.json()
    return json.id
  }

  /** Applies a batch of Docs API write requests (insertText, updateTextStyle, insertTable, ...). */
  async function batchUpdate(documentId, requests) {
    const token = await accessToken()
    const res = await fetchImpl(`${DOCS_API}${encodeURIComponent(documentId)}:batchUpdate`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ requests }),
    })
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      throw new PublisherError(`Google Docs write failed (HTTP ${res.status}). ${body.slice(0, 300)}`.trim(), {
        code: 'DOC_WRITE_FAILED',
        status: 502,
        recoverable: true,
      })
    }
    return res.json()
  }

  /**
   * Re-reads the live document structure — needed right after inserting a table, since
   * batchUpdate's response does not report the new table's cell indices.
   */
  async function getDocumentStructure(documentId) {
    return getDocument(documentId)
  }

  return { getDocument, createDocument, batchUpdate, getDocumentStructure }
}
