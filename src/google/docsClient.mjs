/**
 * Google Docs API (v1) + Drive API (v3) client using OAuth 2.0 user authentication (not a
 * service account — a personal/consumer Google account has no Workspace, and service accounts
 * have no Drive storage quota of their own: creating a new file under a service account fails
 * with "Service Accounts do not have storage quota" unless the file's parent is a Shared Drive,
 * which requires Google Workspace). Instead, a one-time human consent (scripts/google-oauth-
 * setup.mjs) yields a refresh token; this client exchanges it for a short-lived access token on
 * each cold start, cached in memory exactly like the old JWT-bearer flow cached its token.
 *
 * New Docs are created inside a "Rytsense Blog Publisher" folder in the connected account's own
 * My Drive — found-or-created lazily (see resolveFolderId), not a fixed id from config.
 */
import { PublisherError } from '../util/misc.mjs'

const TOKEN_URL = 'https://oauth2.googleapis.com/token'
// Unchanged from the service-account era — same two scopes, just obtained via user consent now.
export const OAUTH_SCOPE = 'https://www.googleapis.com/auth/documents https://www.googleapis.com/auth/drive.file'
const DOCS_API = 'https://docs.googleapis.com/v1/documents/'
const DRIVE_FILES_API = 'https://www.googleapis.com/drive/v3/files'
export const DRIVE_FOLDER_NAME = 'Rytsense Blog Publisher'

const isValidFolderId = (id) => typeof id === 'string' && id.trim() !== ''

export function createDocsClient({ oauthClientId, oauthClientSecret, oauthRefreshToken } = {}, { fetchImpl = fetch } = {}) {
  let cachedToken = null // { token, expiresAt }
  let cachedFolderId = null

  async function accessToken() {
    if (!oauthClientId || !oauthClientSecret || !oauthRefreshToken) {
      throw new PublisherError(
        'Google access is not configured. Run `node scripts/google-oauth-setup.mjs` once (one-time browser ' +
          'sign-in), then set GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET and GOOGLE_OAUTH_REFRESH_TOKEN ' +
          'in tools/blog-publisher/.env.',
        { code: 'GOOGLE_NOT_CONFIGURED', status: 503 },
      )
    }
    if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) return cachedToken.token
    const res = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: oauthClientId,
        client_secret: oauthClientSecret,
        refresh_token: oauthRefreshToken,
        grant_type: 'refresh_token',
      }),
    })
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      const revoked = body.includes('invalid_grant')
      throw new PublisherError(
        revoked
          ? 'The saved Google authorization has expired or been revoked. Run `node scripts/google-oauth-setup.mjs` ' +
              'again to reconnect, then update GOOGLE_OAUTH_REFRESH_TOKEN.'
          : `Google sign-in failed (HTTP ${res.status}). Check GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET.`,
        { code: revoked ? 'GOOGLE_TOKEN_REVOKED' : 'GOOGLE_AUTH_FAILED', status: 502, recoverable: !revoked },
      )
    }
    const json = await res.json()
    cachedToken = { token: json.access_token, expiresAt: Date.now() + (json.expires_in || 3600) * 1000 }
    return cachedToken.token
  }

  // Content for publishing uses PREVIEW_WITHOUT_SUGGESTIONS: the document as if every pending
  // suggestion were rejected. The default for an editor (SUGGESTIONS_INLINE) mixes unaccepted
  // suggested text — and text suggested for deletion — into the content, which would then be
  // published as if accepted. getDocumentStructure keeps the default view, because its indexes
  // feed batchUpdate, which works on the document as stored (suggestions included).
  async function getDocument(documentId, { suggestionsViewMode = 'PREVIEW_WITHOUT_SUGGESTIONS' } = {}) {
    const token = await accessToken()
    const query = suggestionsViewMode ? `?suggestionsViewMode=${suggestionsViewMode}` : ''
    const res = await fetchImpl(`${DOCS_API}${encodeURIComponent(documentId)}${query}`, {
      headers: { authorization: `Bearer ${token}` },
    })
    if (res.status === 403 || res.status === 404) {
      throw new PublisherError(
        `The publisher cannot open this document (HTTP ${res.status}). Make sure it is in the Google account ` +
          'this publisher is connected to (or shared with that account as at least a Viewer), then try again.',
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
   * Looks up the "Rytsense Blog Publisher" folder, oldest first. If more than one folder of this
   * name exists, callers that can see them all pick the same (oldest) one; search can lag behind
   * new folders, so this is not a guarantee (see resolveFolderId). Nothing is ever deleted.
   */
  async function findFolder(token) {
    const q = `name='${DRIVE_FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`
    const res = await fetchImpl(`${DRIVE_FILES_API}?q=${encodeURIComponent(q)}&fields=files(id,createdTime)&orderBy=createdTime`, {
      headers: { authorization: `Bearer ${token}` },
    })
    if (!res.ok) {
      throw new PublisherError(`Could not look up the "${DRIVE_FOLDER_NAME}" Drive folder (HTTP ${res.status}).`, {
        code: 'DRIVE_LOOKUP_FAILED',
        status: 502,
        recoverable: true,
      })
    }
    const { files } = await res.json()
    return files && files.length ? files[0].id : null
  }

  async function createFolder(token) {
    const res = await fetchImpl(DRIVE_FILES_API, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: DRIVE_FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' }),
    })
    if (!res.ok) {
      throw new PublisherError(`Could not create the "${DRIVE_FOLDER_NAME}" Drive folder (HTTP ${res.status}).`, {
        code: 'DRIVE_FOLDER_CREATE_FAILED',
        status: 502,
        recoverable: true,
      })
    }
    const json = await res.json().catch(() => null)
    if (!isValidFolderId(json?.id)) {
      throw new PublisherError(`Google Drive did not return an id for the new "${DRIVE_FOLDER_NAME}" folder.`, {
        code: 'DRIVE_FOLDER_CREATE_FAILED',
        status: 502,
        recoverable: true,
      })
    }
    return json.id
  }

  /**
   * The folder new Docs go into: the "Rytsense Blog Publisher" folder, found or created on first
   * use and cached for the life of the process.
   *
   * This is best-effort, not guaranteed, deduplication: Drive has no atomic
   * "create if not exists", and files.list results can lag behind a just-made files.create. Two
   * first-ever calls racing (e.g. two cold starts) may each create a folder; the post-create
   * re-list picks the oldest one visible, which usually makes them agree, but if the other
   * folder has not shown up in search yet each keeps its own. Nothing is ever deleted — the
   * worst case is a duplicate same-named folder.
   */
  async function resolveFolderId() {
    if (cachedFolderId) return cachedFolderId
    const token = await accessToken()
    const existing = await findFolder(token)
    if (isValidFolderId(existing)) {
      cachedFolderId = existing
      return cachedFolderId
    }
    const createdId = await createFolder(token)
    // Search may not show the new folder yet; fall back to it rather than to nothing.
    const relisted = await findFolder(token)
    const folderId = isValidFolderId(relisted) ? relisted : createdId
    if (!isValidFolderId(folderId)) {
      throw new PublisherError(`Could not determine the "${DRIVE_FOLDER_NAME}" Drive folder id. Try again in a minute.`, {
        code: 'DRIVE_FOLDER_UNRESOLVED',
        status: 502,
        recoverable: true,
      })
    }
    cachedFolderId = folderId
    return cachedFolderId
  }

  /**
   * Creates a new, empty Google Doc inside the "Rytsense Blog Publisher" My Drive folder. Racing
   * first-time calls may end up in different same-named folders (see resolveFolderId).
   */
  async function createDocument({ title }) {
    const folderId = await resolveFolderId()
    const token = await accessToken()
    const res = await fetchImpl(DRIVE_FILES_API, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: title, mimeType: 'application/vnd.google-apps.document', parents: [folderId] }),
    })
    if (!res.ok) {
      throw new PublisherError(`Could not create the Google Doc (HTTP ${res.status}). Check that the Google account is still connected (GOOGLE_OAUTH_REFRESH_TOKEN).`, {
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
    return getDocument(documentId, { suggestionsViewMode: null })
  }

  return { getDocument, createDocument, batchUpdate, getDocumentStructure }
}
