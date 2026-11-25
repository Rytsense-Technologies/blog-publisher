/**
 * Google Docs API (v1) client using a service account. No googleapis
 * dependency: the OAuth JWT-bearer flow is a signed RS256 JWT exchanged for
 * an access token. Runs server-side only.
 */
import crypto from 'node:crypto'
import { PublisherError } from '../util/misc.mjs'

const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const SCOPE = 'https://www.googleapis.com/auth/documents.readonly'
const DOCS_API = 'https://docs.googleapis.com/v1/documents/'

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')

export function buildServiceAccountJwt({ clientEmail, privateKey }, nowSeconds = Math.floor(Date.now() / 1000)) {
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const claims = b64url(
    JSON.stringify({ iss: clientEmail, scope: SCOPE, aud: TOKEN_URL, iat: nowSeconds, exp: nowSeconds + 3600 }),
  )
  const signature = crypto.sign('RSA-SHA256', Buffer.from(`${header}.${claims}`), privateKey)
  return `${header}.${claims}.${b64url(signature)}`
}

export function createDocsClient({ clientEmail, privateKey }, { fetchImpl = fetch } = {}) {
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

  return { getDocument }
}
