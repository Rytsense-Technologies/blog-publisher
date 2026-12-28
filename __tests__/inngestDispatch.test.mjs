/**
 * HTTP-layer branching: with INNGEST_EVENT_KEY set, /api/blog/import and .../publish send an
 * Inngest event and return 202 instead of running the pipeline inline (src/server/app.mjs).
 * The Inngest functions' own behavior is covered by inngest.test.mjs; this only checks that the
 * HTTP routes dispatch correctly and fall back to the direct pipeline calls when Inngest isn't
 * configured (the default, and the only path the rest of the test suite exercises).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import http from 'node:http'
import { createApp } from '../src/server/app.mjs'
import { createAuth, hashPassword } from '../src/server/auth.mjs'
import { silentLogger } from '../src/util/log.mjs'
import { setup } from './fixtures/mocks.mjs'
import { sampleBlogDoc } from './fixtures/docs.mjs'

const DOC_URL = 'https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit'

function fakeInngest() {
  const sent = []
  return { sent, send: async (event) => { sent.push(event) } }
}

/** Collects log calls instead of discarding them, so C2 regression tests can inspect what was logged. */
function collectingLogger() {
  const entries = { info: [], warn: [], error: [] }
  return {
    entries,
    info: (msg, meta) => entries.info.push({ msg, meta }),
    warn: (msg, meta) => entries.warn.push({ msg, meta }),
    error: (msg, meta) => entries.error.push({ msg, meta }),
  }
}

describe('HTTP routes dispatch to Inngest when INNGEST_EVENT_KEY is set', () => {
  let server
  let base
  let t
  let inngest
  let cookie
  const secret = 'z'.repeat(40)
  const prevKey = process.env.INNGEST_EVENT_KEY

  beforeAll(async () => {
    process.env.INNGEST_EVENT_KEY = 'test-key'
    t = setup({ docJson: sampleBlogDoc() })
    inngest = fakeInngest()
    const auth = createAuth({ accounts: `ram:${hashPassword('a-long-password-1')}`, sessionSecret: secret, secureCookies: false })
    const config = { ...t.config, google: { oauthClientId: 'x', oauthClientSecret: 'y', oauthRefreshToken: 'z' }, sanity: { token: 't' }, sessionSecret: secret, accounts: 'ram:x' }
    server = http.createServer(createApp({ config, auth, pipeline: t.pipeline, store: t.store, docs: t.docs, logger: silentLogger, inngest }))
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${server.address().port}`
    const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-publisher-request': '1' }, body: JSON.stringify({ name: 'ram', password: 'a-long-password-1' }) })
    cookie = login.headers.get('set-cookie').split(';')[0]
  })
  afterAll(() => {
    server.close()
    if (prevKey === undefined) delete process.env.INNGEST_EVENT_KEY
    else process.env.INNGEST_EVENT_KEY = prevKey
  })

  const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-publisher-request': '1', cookie }, body: JSON.stringify(body) })

  it('import: creates the job, sends blog/import.requested, returns 202 without running analysis inline', async () => {
    const res = await post('/api/blog/import', { url: DOC_URL })
    expect(res.status).toBe(202)
    const job = await res.json()
    expect(job.status).toBe('importing') // not yet analyzed — that happens in the Inngest function
    expect(inngest.sent).toContainEqual({ name: 'blog/import.requested', data: { jobId: job.id, user: 'ram' } })
    // Confirmed not run inline: the stored job has no preview yet.
    expect(t.store.get(job.id).preview).toBeFalsy()
  })

  it('publish: validates with checkPublishable, sends blog/publish.requested, returns 202 without claiming the job itself', async () => {
    const imported = await t.pipeline.importDoc(DOC_URL, 'ram')
    expect(imported.status).toBe('ready')
    const res = await post(`/api/blog/${imported.id}/publish`, {})
    expect(res.status).toBe(202)
    expect(inngest.sent).toContainEqual({ name: 'blog/publish.requested', data: { jobId: imported.id, user: 'ram' } })
    // The HTTP route itself never claimed/mutated the job — still 'ready', waiting for the function.
    expect(t.store.get(imported.id).status).toBe('ready')
  })

  it('publish: refuses up front (no event sent) for a job that is not publishable', async () => {
    const originalDoc = t.docs.current
    t.docs.current = sampleBlogDoc({ meta: { Author: 'Nobody' } })
    const invalid = await t.pipeline.importDoc(DOC_URL, 'ram')
    expect(invalid.status).toBe('invalid')
    t.docs.current = originalDoc

    const before = inngest.sent.length
    const res = await post(`/api/blog/${invalid.id}/publish`, {})
    expect(res.status).toBe(422)
    expect((await res.json()).code).toBe('INVALID')
    expect(inngest.sent.length).toBe(before) // nothing dispatched
  })
})

describe('C2 regression: inngest.send() failure after import job creation', () => {
  let server
  let base
  let t
  let cookie
  const secret = 'y'.repeat(40)
  const prevKey = process.env.INNGEST_EVENT_KEY

  async function start(inngest, logger = silentLogger) {
    process.env.INNGEST_EVENT_KEY = 'test-key'
    t = setup({ docJson: sampleBlogDoc() })
    const auth = createAuth({ accounts: `ram:${hashPassword('a-long-password-1')}`, sessionSecret: secret, secureCookies: false })
    const config = { ...t.config, google: { oauthClientId: 'x', oauthClientSecret: 'y', oauthRefreshToken: 'z' }, sanity: { token: 't' }, sessionSecret: secret, accounts: 'ram:x' }
    server = http.createServer(createApp({ config, auth, pipeline: t.pipeline, store: t.store, docs: t.docs, logger, inngest }))
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${server.address().port}`
    const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-publisher-request': '1' }, body: JSON.stringify({ name: 'ram', password: 'a-long-password-1' }) })
    cookie = login.headers.get('set-cookie').split(';')[0]
  }
  afterAll(() => {
    if (prevKey === undefined) delete process.env.INNGEST_EVENT_KEY
    else process.env.INNGEST_EVENT_KEY = prevKey
  })

  const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-publisher-request': '1', cookie }, body: JSON.stringify(body) })

  it('dispatch failing: the job is marked failed (recoverable), a clear error is returned, and no duplicate job is created', async () => {
    const logger = collectingLogger()
    await start({ send: async () => { throw new Error('ECONNREFUSED talking to Inngest') } }, logger)

    const res = await post('/api/blog/import', { url: DOC_URL })
    expect(res.status).toBe(503)
    const body = await res.json()
    expect(body.code).toBe('DISPATCH_FAILED')

    const jobs = await t.store.list()
    expect(jobs).toHaveLength(1) // not zero (the job really was recorded), not two (no duplicate)
    expect(jobs[0].status).toBe('failed')
    expect(jobs[0].lastError).toMatchObject({ code: 'DISPATCH_FAILED', recoverable: true })
    expect(logger.entries.error.some((e) => e.msg === 'inngest dispatch failed for import')).toBe(true)
    await server.close()
  })

  it('dispatch failing with a credential-shaped message: the stored error is redacted', async () => {
    const logger = collectingLogger()
    await start({ send: async () => { throw new Error('connect ECONNREFUSED postgres://neondb_owner:TopSecret99@ep-host.neon.tech/neondb') } }, logger)

    await post('/api/blog/import', { url: DOC_URL })
    const jobs = await t.store.list()
    expect(jobs[0].lastError.message).not.toContain('TopSecret99')
    expect(jobs[0].lastError.message).toContain('[redacted]')
    await server.close()
  })

  it('recovery update also failing: still returns a clear error, never reports success, and logs the recovery failure safely', async () => {
    const logger = collectingLogger()
    await start({ send: async () => { throw new Error('dispatch failed') } }, logger)
    const originalUpdate = t.store.update
    t.store.update = async () => { throw new Error('store.update failed too: postgres://neondb_owner:ShouldNotAppear1@ep-host.neon.tech/neondb') }

    const res = await post('/api/blog/import', { url: DOC_URL })
    expect(res.status).toBe(503)
    expect((await res.json()).code).toBe('DISPATCH_FAILED')

    t.store.update = originalUpdate
    const jobs = await t.store.list()
    expect(jobs).toHaveLength(1)
    expect(jobs[0].status).toBe('importing') // the recovery write never landed — status is NOT falsely "failed" either
    const recoveryLog = logger.entries.error.find((e) => e.msg === 'import recovery update failed after dispatch failure')
    expect(recoveryLog).toBeTruthy()
    expect(JSON.stringify(recoveryLog)).not.toContain('ShouldNotAppear1')
    expect(JSON.stringify(recoveryLog)).toContain('[redacted]')
    await server.close()
  })

  it('publish dispatch failing: a clear 503 is returned and the job stays publishable', async () => {
    const logger = collectingLogger()
    await start({ send: async () => { throw new Error('ECONNREFUSED talking to Inngest') } }, logger)
    const imported = await t.pipeline.importDoc(DOC_URL, 'ram')
    expect(imported.status).toBe('ready')

    const res = await post(`/api/blog/${imported.id}/publish`, {})
    expect(res.status).toBe(503)
    expect((await res.json()).code).toBe('DISPATCH_FAILED')
    expect(t.store.get(imported.id).status).toBe('ready')
    expect(logger.entries.error.some((e) => e.msg === 'inngest dispatch failed for publish')).toBe(true)
    await server.close()
  })

  it('successful dispatch is unaffected by the new error handling', async () => {
    const inngest = fakeInngest()
    await start(inngest)
    const res = await post('/api/blog/import', { url: DOC_URL })
    expect(res.status).toBe(202)
    const job = await res.json()
    expect(job.status).toBe('importing')
    expect(inngest.sent).toContainEqual({ name: 'blog/import.requested', data: { jobId: job.id, user: 'ram' } })
    expect((await t.store.list())).toHaveLength(1)
    await server.close()
  })
})
