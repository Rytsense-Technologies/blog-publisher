// src/google/docsClient.mjs — OAuth 2.0 user authentication (refresh token → access token),
// My Drive folder find-or-create, and Docs/Drive API error handling. No real network calls;
// fetchImpl is a hand-rolled router over the exact URLs/methods the client is expected to hit.
import { describe, it, expect } from 'vitest'
import { createDocsClient, OAUTH_SCOPE, DRIVE_FOLDER_NAME } from '../src/google/docsClient.mjs'

const CREDS = { oauthClientId: 'client-id', oauthClientSecret: 'client-secret', oauthRefreshToken: 'refresh-token' }

function tokenResponse(overrides = {}) {
  return Response.json({ access_token: 'access-tok', expires_in: 3600, ...overrides })
}

describe('authentication', () => {
  it('fails clearly when OAuth credentials are not configured', async () => {
    await expect(createDocsClient({}).getDocument('x')).rejects.toThrow(/GOOGLE_OAUTH_CLIENT_ID/)
  })

  it('exchanges the refresh token for an access token via the refresh_token grant', async () => {
    const calls = []
    const fetchImpl = async (url, opts) => {
      calls.push({ url, opts })
      if (url === 'https://oauth2.googleapis.com/token') {
        const body = new URLSearchParams(opts.body)
        expect(body.get('grant_type')).toBe('refresh_token')
        expect(body.get('refresh_token')).toBe('refresh-token')
        expect(body.get('client_id')).toBe('client-id')
        expect(body.get('client_secret')).toBe('client-secret')
        return tokenResponse()
      }
      expect(opts.headers.authorization).toBe('Bearer access-tok')
      // Unaccepted suggestions must never reach a post: read the doc without them.
      expect(new URL(url).searchParams.get('suggestionsViewMode')).toBe('PREVIEW_WITHOUT_SUGGESTIONS')
      return Response.json({ title: 'T', body: { content: [] } })
    }
    const c = createDocsClient(CREDS, { fetchImpl })
    expect((await c.getDocument('abc')).title).toBe('T')
  })

  it('never sends the client secret or refresh token anywhere except the token endpoint', async () => {
    const fetchImpl = async (url, opts) => {
      if (url === 'https://oauth2.googleapis.com/token') return tokenResponse()
      expect(JSON.stringify(opts)).not.toMatch(/client-secret|refresh-token/)
      return Response.json({ title: 'T', body: { content: [] } })
    }
    await createDocsClient(CREDS, { fetchImpl }).getDocument('abc')
  })
})

describe('token refresh / caching', () => {
  it('caches the access token across calls (one token exchange for two getDocument calls)', async () => {
    const calls = []
    const fetchImpl = async (url) => {
      calls.push(url)
      if (url === 'https://oauth2.googleapis.com/token') return tokenResponse()
      return Response.json({ title: 'T', body: { content: [] } })
    }
    const c = createDocsClient(CREDS, { fetchImpl })
    await c.getDocument('abc')
    await c.getDocument('abc')
    expect(calls.filter((u) => u.includes('oauth2'))).toHaveLength(1)
  })

  it('re-fetches once the cached token is at (or near) its expiry', async () => {
    const calls = []
    const fetchImpl = async (url) => {
      calls.push(url)
      // -1000, not 0: `json.expires_in || 3600` (docsClient.mjs) treats a falsy 0 as "not sent",
      // falling back to the 3600s default — matching real Google responses, which never send 0.
      if (url === 'https://oauth2.googleapis.com/token') return tokenResponse({ expires_in: -1000 })
      return Response.json({ title: 'T', body: { content: [] } })
    }
    const c = createDocsClient(CREDS, { fetchImpl })
    await c.getDocument('abc')
    await c.getDocument('abc')
    expect(calls.filter((u) => u.includes('oauth2'))).toHaveLength(2)
  })

  it('reports a revoked/expired authorization distinctly from a generic auth failure', async () => {
    const fetchImpl = async (url) =>
      url === 'https://oauth2.googleapis.com/token'
        ? new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }), { status: 400 })
        : new Response('', { status: 200 })
    await expect(createDocsClient(CREDS, { fetchImpl }).getDocument('x')).rejects.toThrow(/Run `node scripts\/google-oauth-setup\.mjs` again/)
  })

  it('reports a generic Google sign-in failure when the token endpoint is unreachable/errors for another reason', async () => {
    const fetchImpl = async (url) => (url === 'https://oauth2.googleapis.com/token' ? new Response('server error', { status: 500 }) : new Response('', { status: 200 }))
    await expect(createDocsClient(CREDS, { fetchImpl }).getDocument('x')).rejects.toThrow(/Google sign-in failed \(HTTP 500\)/)
  })
})

// Stateful fake: `existingFolders` only seeds the starting state — a folder created through
// this router is pushed into `folders` too, so a later files.list call (the post-create
// re-check in resolveFolderId) actually sees it, instead of a frozen snapshot.
function driveRouter({ existingFolders = [], onFolderCreate, onDocCreate, onFilesList } = {}) {
  const calls = { list: 0, folderCreate: 0, docCreate: 0 }
  const folders = [...existingFolders]
  let created = 0
  const fetchImpl = async (url, opts = {}) => {
    if (url === 'https://oauth2.googleapis.com/token') return tokenResponse()
    if (url.startsWith('https://www.googleapis.com/drive/v3/files?')) {
      calls.list++
      onFilesList?.(url)
      expect(url).toContain(encodeURIComponent(DRIVE_FOLDER_NAME))
      expect(url).toContain('orderBy=createdTime')
      const sorted = [...folders].sort((a, b) => a.createdTime.localeCompare(b.createdTime))
      return Response.json({ files: sorted })
    }
    if (url === 'https://www.googleapis.com/drive/v3/files' && opts.method === 'POST') {
      const body = JSON.parse(opts.body)
      if (body.mimeType === 'application/vnd.google-apps.folder') {
        calls.folderCreate++
        const id = `new-folder-id-${++created}`
        folders.push({ id, createdTime: `2026-06-01T00:00:${String(created).padStart(2, '0')}Z` })
        onFolderCreate?.(body)
        return Response.json({ id })
      }
      calls.docCreate++
      onDocCreate?.(body)
      return Response.json({ id: 'new-doc-id' })
    }
    if (opts.method === 'DELETE') throw new Error('unexpected DELETE call — folders/files must never be auto-deleted')
    throw new Error(`unexpected fetch: ${url}`)
  }
  return { fetchImpl, calls, folders }
}

describe('My Drive folder — find-or-create', () => {
  it('creates the folder when none exists yet, then creates the Doc inside it', async () => {
    const { fetchImpl, calls } = driveRouter({ existingFolders: [] })
    const docId = await createDocsClient(CREDS, { fetchImpl }).createDocument({ title: 'My Post' })
    expect(docId).toBe('new-doc-id')
    expect(calls.folderCreate).toBe(1)
  })

  it('names the created folder "Rytsense Blog Publisher"', async () => {
    let createdFolderBody = null
    const { fetchImpl } = driveRouter({ existingFolders: [], onFolderCreate: (body) => (createdFolderBody = body) })
    await createDocsClient(CREDS, { fetchImpl }).createDocument({ title: 'My Post' })
    expect(createdFolderBody).toEqual({ name: DRIVE_FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' })
  })

  it('reuses an existing folder instead of creating a duplicate', async () => {
    const { fetchImpl, calls } = driveRouter({ existingFolders: [{ id: 'existing-folder', createdTime: '2026-01-01T00:00:00Z' }] })
    let docBody = null
    const client = createDocsClient(CREDS, { fetchImpl: async (url, opts) => {
      if (url === 'https://www.googleapis.com/drive/v3/files' && opts.method === 'POST') {
        const body = JSON.parse(opts.body)
        if (body.mimeType !== 'application/vnd.google-apps.folder') docBody = body
      }
      return fetchImpl(url, opts)
    } })
    await client.createDocument({ title: 'My Post' })
    expect(calls.folderCreate).toBe(0)
    expect(docBody.parents).toEqual(['existing-folder'])
  })

  it('self-heals when more than one folder of that name already exists — always picks the same (oldest) one', async () => {
    const { fetchImpl } = driveRouter({
      existingFolders: [{ id: 'oldest-folder', createdTime: '2026-01-01T00:00:00Z' }, { id: 'duplicate-folder', createdTime: '2026-02-01T00:00:00Z' }],
    })
    const calls = []
    const wrapped = async (url, opts) => {
      const res = await fetchImpl(url, opts)
      if (url === 'https://www.googleapis.com/drive/v3/files' && opts?.method === 'POST') calls.push(JSON.parse(opts.body))
      return res
    }
    await createDocsClient(CREDS, { fetchImpl: wrapped }).createDocument({ title: 'A' })
    expect(calls[0].parents).toEqual(['oldest-folder'])
  })

  it('is idempotent within a process — the folder is resolved once and reused by later createDocument calls', async () => {
    const { fetchImpl, calls } = driveRouter({ existingFolders: [] })
    const client = createDocsClient(CREDS, { fetchImpl })
    await client.createDocument({ title: 'First' })
    await client.createDocument({ title: 'Second' })
    // 2, not 1: the first call's resolveFolderId does an initial search (empty) AND a re-check
    // right after creating (see "converges on one canonical folder" below) — both happen before
    // anything is cached. The second createDocument call hits the cache and adds zero more.
    expect(calls.list).toBe(2)
    expect(calls.folderCreate).toBe(1) // never created twice
    expect(calls.docCreate).toBe(2) // but two Docs were still created, each in that one folder
  })

  it('converges on one canonical folder when two concurrent first-time calls race', async () => {
    // Simulates two cold starts (e.g. two concurrent Vercel invocations) that both see no
    // folder yet. A barrier holds each instance's *first* files.list call until both have
    // issued one, and each instance's folder-create call until both have issued one too — so
    // both genuinely observe "nothing exists" before either acts, then both genuinely create a
    // folder, which is the exact race resolveFolderId is meant to survive without deleting
    // anything.
    const folders = []
    let listCalls = 0
    let createCalls = 0
    const listWaiters = []
    const createWaiters = []
    function releaseWhenBoth(waiters, resolve) {
      waiters.push(resolve)
      if (waiters.length === 2) {
        const toRelease = waiters.splice(0, waiters.length)
        toRelease.forEach((w) => w())
      }
    }

    async function fetchImpl(url, opts = {}) {
      if (url === 'https://oauth2.googleapis.com/token') return tokenResponse()
      if (url.startsWith('https://www.googleapis.com/drive/v3/files?')) {
        listCalls++
        if (listCalls <= 2) await new Promise((resolve) => releaseWhenBoth(listWaiters, resolve))
        const sorted = [...folders].sort((a, b) => a.createdTime.localeCompare(b.createdTime))
        return Response.json({ files: sorted })
      }
      if (url === 'https://www.googleapis.com/drive/v3/files' && opts.method === 'POST') {
        const body = JSON.parse(opts.body)
        if (body.mimeType === 'application/vnd.google-apps.folder') {
          createCalls++
          const myOrdinal = createCalls // captured before awaiting — createCalls itself keeps changing
          if (myOrdinal <= 2) await new Promise((resolve) => releaseWhenBoth(createWaiters, resolve))
          const id = `race-folder-${myOrdinal}`
          folders.push({ id, createdTime: `2026-06-01T00:00:0${myOrdinal}Z` })
          return Response.json({ id })
        }
        return Response.json({ id: `race-doc-${Math.random()}` })
      }
      if (opts.method === 'DELETE') throw new Error('unexpected DELETE call — must never auto-delete')
      throw new Error(`unexpected fetch: ${url}`)
    }

    const docBodies = []
    const wrapped = async (url, opts) => {
      if (url === 'https://www.googleapis.com/drive/v3/files' && opts?.method === 'POST') {
        const body = JSON.parse(opts.body)
        if (body.mimeType !== 'application/vnd.google-apps.folder') docBodies.push(body)
      }
      return fetchImpl(url, opts)
    }

    const clientA = createDocsClient(CREDS, { fetchImpl: wrapped })
    const clientB = createDocsClient(CREDS, { fetchImpl: wrapped })
    await Promise.all([clientA.createDocument({ title: 'A' }), clientB.createDocument({ title: 'B' })])

    expect(folders.length).toBe(2) // the race really did create two folders — nothing hid that
    expect(docBodies).toHaveLength(2)
    // Both instances converged on the same folder — and specifically the oldest of the two
    // that the race actually produced, not an arbitrary/different one each. Which of the two
    // created folders happens to end up oldest is a timing detail of this run, not something to
    // hardcode; what matters is that every caller agrees on whichever one that is.
    const oldest = [...folders].sort((a, b) => a.createdTime.localeCompare(b.createdTime))[0]
    expect(docBodies[0].parents).toEqual(docBodies[1].parents)
    expect(docBodies[0].parents).toEqual([oldest.id])
  })

  // Real Drive search can lag behind files.create; these fakes never show new folders in list.
  function laggingDrive() {
    const docBodies = []
    let created = 0
    const fetchImpl = async (url, opts = {}) => {
      if (url === 'https://oauth2.googleapis.com/token') return tokenResponse()
      if (url.startsWith('https://www.googleapis.com/drive/v3/files?')) return Response.json({ files: [] })
      if (url === 'https://www.googleapis.com/drive/v3/files' && opts.method === 'POST') {
        const body = JSON.parse(opts.body)
        if (body.mimeType === 'application/vnd.google-apps.folder') return Response.json({ id: `lag-folder-${++created}` })
        docBodies.push(body)
        return Response.json({ id: 'doc' })
      }
      if (opts.method === 'DELETE') throw new Error('unexpected DELETE call — must never auto-delete')
      throw new Error(`unexpected fetch: ${url}`)
    }
    return { fetchImpl, docBodies }
  }

  it('falls back to the folder it just created when search has not caught up yet — never parents: [null]', async () => {
    const { fetchImpl, docBodies } = laggingDrive()
    await createDocsClient(CREDS, { fetchImpl }).createDocument({ title: 'A' })
    expect(docBodies[0].parents).toEqual(['lag-folder-1'])
  })

  it('under search lag, racing instances may each keep their own folder — a duplicate, never a failure or deletion', async () => {
    const { fetchImpl, docBodies } = laggingDrive()
    await Promise.all([
      createDocsClient(CREDS, { fetchImpl }).createDocument({ title: 'A' }),
      createDocsClient(CREDS, { fetchImpl }).createDocument({ title: 'B' }),
    ])
    expect(docBodies).toHaveLength(2)
    for (const b of docBodies) expect(b.parents[0]).toMatch(/^lag-folder-\d$/)
  })
})

describe('My Drive folder — response validation', () => {
  // listFiles: per-call files arrays (last one repeats); createBody: the folder-create JSON body.
  function validatingDrive({ listFiles = [[]], createBody = { id: 'created-folder' } } = {}) {
    const calls = { list: 0, folderCreate: 0, docCreate: 0 }
    const docBodies = []
    const fetchImpl = async (url, opts = {}) => {
      if (url === 'https://oauth2.googleapis.com/token') return tokenResponse()
      if (url.startsWith('https://www.googleapis.com/drive/v3/files?')) {
        const files = listFiles[Math.min(calls.list, listFiles.length - 1)]
        calls.list++
        return Response.json({ files })
      }
      if (url === 'https://www.googleapis.com/drive/v3/files' && opts.method === 'POST') {
        const body = JSON.parse(opts.body)
        if (body.mimeType === 'application/vnd.google-apps.folder') {
          calls.folderCreate++
          return Response.json(createBody)
        }
        calls.docCreate++
        docBodies.push(body)
        return Response.json({ id: 'doc' })
      }
      if (opts.method === 'DELETE') throw new Error('unexpected DELETE call — must never auto-delete')
      throw new Error(`unexpected fetch: ${url}`)
    }
    return { fetchImpl, calls, docBodies }
  }

  it('uses the id from a valid folder-create response', async () => {
    const { fetchImpl, docBodies } = validatingDrive({ createBody: { id: 'fresh-folder' } })
    await createDocsClient(CREDS, { fetchImpl }).createDocument({ title: 'A' })
    expect(docBodies[0].parents).toEqual(['fresh-folder'])
  })

  it('rejects a folder-create response with no id — and sends no Doc create request', async () => {
    const { fetchImpl, calls } = validatingDrive({ createBody: {} })
    await expect(createDocsClient(CREDS, { fetchImpl }).createDocument({ title: 'A' })).rejects.toMatchObject({ code: 'DRIVE_FOLDER_CREATE_FAILED' })
    expect(calls.docCreate).toBe(0)
  })

  it('rejects a folder-create response with an empty-string id — and sends no Doc create request', async () => {
    const { fetchImpl, calls } = validatingDrive({ createBody: { id: '' } })
    await expect(createDocsClient(CREDS, { fetchImpl }).createDocument({ title: 'A' })).rejects.toMatchObject({ code: 'DRIVE_FOLDER_CREATE_FAILED' })
    expect(calls.docCreate).toBe(0)
  })

  it('rejects a whitespace-only or non-string created id', async () => {
    for (const id of ['   ', 12345, null]) {
      const { fetchImpl, calls } = validatingDrive({ createBody: { id } })
      await expect(createDocsClient(CREDS, { fetchImpl }).createDocument({ title: 'A' })).rejects.toMatchObject({ code: 'DRIVE_FOLDER_CREATE_FAILED' })
      expect(calls.docCreate).toBe(0)
    }
  })

  it('never uses or caches an invalid folder id from search — every lookup and create invalid fails, and a later call retries', async () => {
    const { fetchImpl, calls } = validatingDrive({ listFiles: [[{ id: 12345 }], [{ id: '' }]], createBody: { id: '' } })
    const client = createDocsClient(CREDS, { fetchImpl })
    await expect(client.createDocument({ title: 'A' })).rejects.toMatchObject({ code: 'DRIVE_FOLDER_CREATE_FAILED' })
    await expect(client.createDocument({ title: 'B' })).rejects.toMatchObject({ code: 'DRIVE_FOLDER_CREATE_FAILED' })
    expect(calls.folderCreate).toBe(2) // nothing invalid was cached, so the second call tried again
    expect(calls.docCreate).toBe(0)
  })

  it('ignores an invalid id from search and falls back to the folder it created', async () => {
    const { fetchImpl, docBodies } = validatingDrive({ listFiles: [[{ id: 12345 }], [{ id: '' }]], createBody: { id: 'created-folder' } })
    await createDocsClient(CREDS, { fetchImpl }).createDocument({ title: 'A' })
    expect(docBodies[0].parents).toEqual(['created-folder'])
  })

  it('reuses an existing folder without creating one', async () => {
    const { fetchImpl, calls, docBodies } = validatingDrive({ listFiles: [[{ id: 'existing', createdTime: '2026-01-01T00:00:00Z' }]] })
    await createDocsClient(CREDS, { fetchImpl }).createDocument({ title: 'A' })
    expect(calls.folderCreate).toBe(0)
    expect(docBodies[0].parents).toEqual(['existing'])
  })

  it('eventual-consistency fallback: search still empty after create → uses the created id', async () => {
    const { fetchImpl, calls, docBodies } = validatingDrive({ listFiles: [[], []], createBody: { id: 'created-folder' } })
    await createDocsClient(CREDS, { fetchImpl }).createDocument({ title: 'A' })
    expect(calls.list).toBe(2)
    expect(docBodies[0].parents).toEqual(['created-folder'])
  })

  it('a failed folder lookup sends no Doc create request', async () => {
    const fetchImpl = async (url, opts = {}) => {
      if (url === 'https://oauth2.googleapis.com/token') return tokenResponse()
      if (url.startsWith('https://www.googleapis.com/drive/v3/files?')) return new Response('', { status: 500 })
      if (opts.method === 'POST') throw new Error('no create request expected after a failed lookup')
      throw new Error(`unexpected fetch: ${url}`)
    }
    await expect(createDocsClient(CREDS, { fetchImpl }).createDocument({ title: 'A' })).rejects.toMatchObject({ code: 'DRIVE_LOOKUP_FAILED' })
  })
})

describe('permissions / failure handling', () => {
  it('DOC_NOT_ACCESSIBLE no longer mentions a service account — points at the connected Google account instead', async () => {
    const fetchImpl = async (url) => (url === 'https://oauth2.googleapis.com/token' ? tokenResponse() : new Response('', { status: 403 }))
    await expect(createDocsClient(CREDS, { fetchImpl }).getDocument('abc')).rejects.toThrow(/Google account this publisher is connected to/)
  })

  it('surfaces a clear error when the Drive folder lookup itself fails', async () => {
    const fetchImpl = async (url) => {
      if (url === 'https://oauth2.googleapis.com/token') return tokenResponse()
      if (url.startsWith('https://www.googleapis.com/drive/v3/files?')) return new Response('', { status: 500 })
      throw new Error('unexpected call')
    }
    await expect(createDocsClient(CREDS, { fetchImpl }).createDocument({ title: 'x' })).rejects.toMatchObject({ code: 'DRIVE_LOOKUP_FAILED' })
  })

  it('surfaces a clear error when folder creation itself fails', async () => {
    const fetchImpl = async (url, opts = {}) => {
      if (url === 'https://oauth2.googleapis.com/token') return tokenResponse()
      if (url.startsWith('https://www.googleapis.com/drive/v3/files?')) return Response.json({ files: [] })
      if (url === 'https://www.googleapis.com/drive/v3/files' && opts.method === 'POST') return new Response('', { status: 403 })
      throw new Error('unexpected call')
    }
    await expect(createDocsClient(CREDS, { fetchImpl }).createDocument({ title: 'x' })).rejects.toMatchObject({ code: 'DRIVE_FOLDER_CREATE_FAILED' })
  })

  it('surfaces a clear error when Doc creation itself fails (folder already resolved)', async () => {
    const fetchImpl = async (url, opts = {}) => {
      if (url === 'https://oauth2.googleapis.com/token') return tokenResponse()
      if (url.startsWith('https://www.googleapis.com/drive/v3/files?')) return Response.json({ files: [{ id: 'folder-1' }] })
      if (url === 'https://www.googleapis.com/drive/v3/files' && opts.method === 'POST') return new Response('', { status: 403 })
      throw new Error('unexpected call')
    }
    await expect(createDocsClient(CREDS, { fetchImpl }).createDocument({ title: 'x' })).rejects.toMatchObject({ code: 'DOC_CREATE_FAILED' })
  })

  it('batchUpdate still surfaces DOC_WRITE_FAILED through the new OAuth token flow', async () => {
    const fetchImpl = async (url) => (url === 'https://oauth2.googleapis.com/token' ? tokenResponse() : new Response('bad request', { status: 400 }))
    await expect(createDocsClient(CREDS, { fetchImpl }).batchUpdate('doc1', [])).rejects.toMatchObject({ code: 'DOC_WRITE_FAILED' })
  })
})

describe('scope', () => {
  it('requests the same two scopes as before (documents + drive.file) — unchanged by the auth-method switch', () => {
    expect(OAUTH_SCOPE).toBe('https://www.googleapis.com/auth/documents https://www.googleapis.com/auth/drive.file')
  })
})
