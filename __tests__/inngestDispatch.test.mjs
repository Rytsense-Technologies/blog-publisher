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
    const config = { ...t.config, google: { clientEmail: 'x', privateKey: 'y' }, sanity: { token: 't' }, sessionSecret: secret, accounts: 'ram:x' }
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
