/**
 * Imports the *real* api/index.mjs and api/inngest.mjs files (not just the pieces they wire
 * together) and invokes their exported handlers against fake req/res objects — closing the gap
 * the rest of the suite leaves (everywhere else tests createApp()/createPipeline() directly with
 * injected mocks). Run with no VERCEL/Inngest env set, so bootstrap()'s production checks don't
 * demand real Neon/Inngest credentials — this still exercises the actual wiring in these files
 * (config -> docs/sanity (lazy) -> store -> pipeline -> auth -> createApp / serve), just not the
 * Vercel-specific branches (those are covered by vercelEntrypoints.test.mjs and inngest.test.mjs
 * without needing a live deployment).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { EventEmitter } from 'node:events'

const REPO_ROOT = path.resolve(import.meta.dirname, '..')
const toUrl = (p) => pathToFileURL(path.join(REPO_ROOT, p)).href

/**
 * A bare EventEmitter with a blind, pre-scheduled 'data'/'end' emission races against whatever
 * body-reading code the handler runs — if it attaches those listeners after the first await
 * rather than synchronously, the emission fires into an empty room and the read hangs forever
 * (that's what happened here: the Inngest SDK's own body reader does exactly that). So instead,
 * this fires the body the first time ANYTHING subscribes to 'data' or 'end' — reactive to
 * whenever the real listener actually gets attached, not a guess about timing.
 */
function fakeReq(method, url, { headers = {}, body } = {}) {
  const req = new EventEmitter()
  req.method = method
  req.url = url
  req.headers = { host: 'publisher.rytsensetech.com', ...headers }
  req.socket = { remoteAddress: '203.0.113.5' }
  const bodyBuf = body !== undefined ? Buffer.from(body) : null
  let delivered = false
  const originalOn = req.on.bind(req)
  req.on = (event, cb) => {
    originalOn(event, cb)
    if (!delivered && (event === 'data' || event === 'end')) {
      delivered = true
      setImmediate(() => {
        if (bodyBuf) req.emit('data', bodyBuf)
        req.emit('end')
      })
    }
    return req
  }
  return req
}
function fakeRes() {
  const res = new EventEmitter()
  res.headers = {}
  res.setHeader = (k, v) => { res.headers[k] = v }
  res.writeHead = (status, headers) => { res.statusCode = status; Object.assign(res.headers, headers || {}) }
  res.chunks = []
  res.write = (c) => res.chunks.push(c)
  res.end = (c) => { if (c) res.chunks.push(c); res.finished = true }
  res.text = () => Buffer.concat(res.chunks.map((c) => Buffer.from(c))).toString()
  return res
}

describe('api/index.mjs (the real Vercel entrypoint file)', () => {
  let handler
  let dataDir
  const prevEnv = {}

  beforeAll(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-api-index-'))
    for (const k of ['VERCEL', 'NODE_ENV', 'RENDER', 'PUBLISHER_DATA_DIR', 'PUBLISHER_SESSION_SECRET', 'PUBLISHER_ACCOUNTS']) prevEnv[k] = process.env[k]
    delete process.env.VERCEL
    delete process.env.RENDER
    process.env.NODE_ENV = 'test'
    process.env.PUBLISHER_DATA_DIR = dataDir
    process.env.PUBLISHER_SESSION_SECRET = 'e'.repeat(40)
    process.env.PUBLISHER_ACCOUNTS = 'ram:x'
    ;({ default: handler } = await import(toUrl('api/index.mjs')))
  })
  afterAll(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  it('exports a callable (req, res) handler', () => {
    expect(typeof handler).toBe('function')
  })

  it('answers GET /healthz', async () => {
    const res = fakeRes()
    await handler(fakeReq('GET', '/healthz'), res)
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.text())).toEqual({ status: 'ok' })
  })

  it('answers GET /api/session without a cookie (unauthenticated)', async () => {
    const res = fakeRes()
    await handler(fakeReq('GET', '/api/session'), res)
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.text())).toMatchObject({ user: null, authConfigured: true })
  })

  it('refuses a GET to a protected API route without signing in', async () => {
    const res = fakeRes()
    await handler(fakeReq('GET', '/api/blog/history'), res)
    expect(res.statusCode).toBe(401)
  })

  it('refuses a POST without the custom header (CSRF defence applies through this entrypoint too)', async () => {
    const res = fakeRes()
    await handler(fakeReq('POST', '/api/login', { headers: { 'content-type': 'application/json' }, body: '{}' }), res)
    expect(res.statusCode).toBe(403)
  })
})

describe('api/inngest.mjs (the real Vercel entrypoint file)', () => {
  let handler
  const prevEnv = {}

  beforeAll(async () => {
    const keys = ['VERCEL', 'RENDER', 'NODE_ENV', 'PUBLISHER_DATA_DIR', 'PUBLISHER_HOST', 'PUBLISHER_SECURE_COOKIES', 'PUBLISHER_SESSION_SECRET', 'PUBLISHER_ACCOUNTS', 'INNGEST_SIGNING_KEY']
    for (const k of keys) prevEnv[k] = process.env[k]
    delete process.env.VERCEL
    delete process.env.RENDER
    process.env.PUBLISHER_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-api-inngest-'))
    process.env.PUBLISHER_HOST = '0.0.0.0' // override the local .env's 127.0.0.1 — see note below
    process.env.PUBLISHER_SECURE_COOKIES = 'true'
    process.env.PUBLISHER_SESSION_SECRET = 'f'.repeat(40)
    process.env.PUBLISHER_ACCOUNTS = 'ram:x'
    // Force "real signing key configured" mode rather than dev-mode (which would try reaching a
    // local Inngest Dev Server) — we want to prove an unsigned request is rejected, not explore
    // dev-mode auto-discovery. NODE_ENV=production is what makes bootstrap()'s productionProblems()
    // check actually run, which is why every other required var above has to be set too.
    process.env.NODE_ENV = 'production'
    process.env.INNGEST_SIGNING_KEY = 'signkey-test-0000000000000000000000000000000000000000000000000000000000000000'
    ;({ default: handler } = await import(toUrl('api/inngest.mjs')))
  })
  afterAll(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  it('exports a callable (req, res) handler', () => {
    expect(typeof handler).toBe('function')
  })

  it('does not crash on an unsigned POST, and does not report success', async () => {
    const res = fakeRes()
    await handler(
      fakeReq('POST', '/api/inngest', { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ event: { name: 'blog/publish.requested', data: { jobId: 'x', user: 'attacker' } } }) }),
      res,
    )
    // Whatever exact status the SDK uses for "unsigned/invalid request", it must not be a 2xx —
    // that would mean an unauthenticated caller could trigger a publish.
    expect(res.statusCode).toBeGreaterThanOrEqual(400)
  })
})
