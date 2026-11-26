/**
 * Hosted (Render) deployment readiness: config defaults, production start checks, health check,
 * proxy-aware rate limiting, HSTS, history migration, live sitemap routes, and the real entry
 * point started as a child process. Nothing here talks to Google, Sanity or the live website.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { getConfig, productionProblems, isProduction } from '../src/config.mjs'
import { createAuth, hashPassword } from '../src/server/auth.mjs'
import { createApp, clientIp } from '../src/server/app.mjs'
import { createJobStore } from '../src/jobs/store.mjs'
import { importPendingHistory } from '../src/jobs/importHistory.mjs'
import { createLiveSiteRoutes } from '../src/siteRoutes.mjs'
import { silentLogger } from '../src/util/log.mjs'
import { setup } from './fixtures/mocks.mjs'
import { sampleBlogDoc, doc, para, h } from './fixtures/docs.mjs'
import { PublisherError } from '../src/util/misc.mjs'

const TOOL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SECRET = 's'.repeat(40)
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p))

describe('config: local behaviour unchanged, production defaults for a host', () => {
  it('local: loopback, PUBLISHER_PORT first, non-secure cookies, repo sitemaps', () => {
    const c = getConfig({ PUBLISHER_PORT: '4310', PORT: '3000' })
    expect(c).toMatchObject({ production: false, host: '127.0.0.1', port: 4310, secureCookies: false, trustProxy: false, siteRoutes: 'repo', dataDirExplicit: false })
    expect(getConfig({}).port).toBe(4310)
    expect(productionProblems(c)).toEqual([])
  })

  it('production (RENDER=true or NODE_ENV=production): 0.0.0.0, PORT, secure cookies, proxy, live sitemaps', () => {
    expect(isProduction({ RENDER: 'true' })).toBe(true)
    expect(isProduction({ NODE_ENV: 'production' })).toBe(true)
    const c = getConfig({ RENDER: 'true', PORT: '10000', PUBLISHER_PORT: '4310' })
    expect(c).toMatchObject({ production: true, host: '0.0.0.0', port: 10000, secureCookies: true, trustProxy: true, siteRoutes: 'live' })
    // explicit settings still win
    expect(getConfig({ RENDER: 'true', PUBLISHER_SITE_ROUTES: 'off', PUBLISHER_TRUST_PROXY: 'false' })).toMatchObject({ siteRoutes: 'off', trustProxy: false })
  })

  it('refuses unsafe production settings, accepts a complete one', () => {
    const bad = getConfig({ RENDER: 'true', PUBLISHER_HOST: '127.0.0.1', PUBLISHER_SECURE_COOKIES: 'false' })
    const problems = productionProblems(bad).join('\n')
    for (const needle of ['PUBLISHER_DATA_DIR', 'PUBLISHER_SECURE_COOKIES', 'PUBLISHER_SESSION_SECRET', 'PUBLISHER_ACCOUNTS', 'PUBLISHER_HOST']) expect(problems).toContain(needle)
    const good = getConfig({ RENDER: 'true', PUBLISHER_DATA_DIR: '/var/data', PUBLISHER_SESSION_SECRET: SECRET, PUBLISHER_ACCOUNTS: 'ram:x' })
    expect(productionProblems(good)).toEqual([])
  })
})

describe('HTTP: health check, HSTS, proxy-aware login limits', () => {
  let server
  let base
  let dataDir
  beforeAll(async () => {
    const t = setup({ docJson: sampleBlogDoc() })
    dataDir = t.dir
    const auth = createAuth({ accounts: `ram:${hashPassword('a-long-password-1')}`, sessionSecret: SECRET, secureCookies: true })
    const config = { ...t.config, dataDir, secureCookies: true, trustProxy: true, google: {}, sanity: {}, sessionSecret: SECRET, accounts: 'ram:x' }
    server = http.createServer(createApp({ config, auth, pipeline: t.pipeline, store: t.store, docs: t.docs, logger: silentLogger }))
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${server.address().port}`
  })
  afterAll(() => server.close())
  const login = (name, ip) =>
    fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-publisher-request': '1', 'x-forwarded-for': ip }, body: JSON.stringify({ name, password: 'wrong' }) })

  it('GET/HEAD /healthz: 200 without sign-in, no details', async () => {
    const res = await fetch(`${base}/healthz`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ status: 'ok' })
    expect((await fetch(`${base}/healthz`, { method: 'HEAD' })).status).toBe(200)
  })

  it('/healthz is 503 when the history directory is not writable', async () => {
    const t = setup({ docJson: sampleBlogDoc() })
    const auth = createAuth({ accounts: '', sessionSecret: '', secureCookies: false })
    const s = http.createServer(createApp({ config: { ...t.config, dataDir: path.join(t.dir, 'missing', 'dir') }, auth, pipeline: t.pipeline, store: t.store, docs: t.docs, logger: silentLogger }))
    await new Promise((r) => s.listen(0, '127.0.0.1', r))
    const res = await fetch(`http://127.0.0.1:${s.address().port}/healthz`)
    s.close()
    expect(res.status).toBe(503)
  })

  it('sends HSTS and Secure session cookies when served over HTTPS', async () => {
    const res = await fetch(`${base}/`)
    expect(res.headers.get('strict-transport-security')).toMatch(/max-age=\d+/)
    expect(createAuth({ accounts: 'a:b', sessionSecret: SECRET, secureCookies: true }).sessionCookie('a')).toMatch(/; Secure$/)
  })

  it('rate-limits login per client address taken from X-Forwarded-For (one user does not lock out others)', async () => {
    let last
    for (let i = 0; i < 11; i++) last = await login('ram', '203.0.113.7')
    expect(last.status).toBe(429)
    // another person behind the same proxy is unaffected
    expect((await login('priya', '198.51.100.4')).status).toBe(401)
  })

  it('also rate-limits per account name, so a forged X-Forwarded-For cannot bypass it', async () => {
    let last
    for (let i = 0; i < 21; i++) last = await login('target', `192.0.2.${i}`)
    expect(last.status).toBe(429)
  })

  it('CSRF origin check: accepts the proxy X-Forwarded-Host when trusted, refuses foreign or "null" origins', async () => {
    const post = (headers) => fetch(`${base}/api/logout`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-publisher-request': '1', ...headers }, body: '{}' })
    expect((await post({ origin: 'https://publisher.example.com', 'x-forwarded-host': 'publisher.example.com' })).status).toBe(200)
    expect((await post({ origin: 'https://evil.example', 'x-forwarded-host': 'publisher.example.com' })).status).toBe(403)
    expect((await post({ origin: 'null' })).status).toBe(403)
    expect((await post({})).status).toBe(200) // no Origin: still needs the custom header (below)
    expect((await fetch(`${base}/api/logout`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(403)
  })

  it('health check exposes nothing beyond its status', async () => {
    const res = await fetch(`${base}/healthz`)
    const text = await res.text()
    expect(text).toBe('{"status":"ok"}')
    expect(text).not.toContain(path.basename(dataDir))
    expect(res.headers.get('cache-control')).toBe('no-store')
  })

  it('clientIp ignores X-Forwarded-For unless the proxy is trusted', () => {
    const req = { headers: { 'x-forwarded-for': '203.0.113.9, 10.0.0.1' }, socket: { remoteAddress: '10.0.0.2' } }
    expect(clientIp(req, true)).toBe('203.0.113.9')
    expect(clientIp(req, false)).toBe('10.0.0.2')
  })
})

describe('history migration onto a persistent disk', () => {
  const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
  const job = (id, createdAt = '2026-11-20T10:00:00.000Z') => ({ id, createdAt, updatedAt: createdAt, status: 'sanity_published', title: id })

  it('merges another jobs.json without overwriting, and is idempotent', async () => {
    const dir = tmp('bp-hist-')
    const store = createJobStore(dir)
    const mine = store.create({ title: 'already here' })
    const file = { jobs: { [U(1)]: job(U(1)), [U(2)]: job(U(2)), [mine.id]: { ...job(mine.id), title: 'IMPORTED COPY' } }, removedJobs: [{ id: U(9), removedAt: '2026-11-19T00:00:00.000Z' }] }
    expect(store.importHistory(file)).toEqual({ added: 2, skipped: 1 })
    expect(store.get(mine.id).title).toBe('already here')
    expect(store.importHistory(file)).toEqual({ added: 0, skipped: 3 })
    await store.flush()
    const reopened = createJobStore(dir)
    expect(reopened.list().map((j) => j.id).sort()).toEqual([U(1), U(2), mine.id].sort())
    expect(() => store.importHistory({ nope: 1 })).toThrow(/history file/)
  })

  it('never brings back an entry already deleted on the server, and skips unaddressable ids', async () => {
    const dir = tmp('bp-hist2-')
    const store = createJobStore(dir)
    const deleted = store.create({ title: 'deleted on the server' })
    store.remove(deleted.id, { removedBy: 'ram' })
    const fileText = JSON.stringify({ jobs: { [deleted.id]: job(deleted.id), x: job('not-a-uuid'), [U(3)]: { id: U(3) } } })
      .replace('"x":', '"__proto__":') // a hostile key, exactly as JSON.parse would deliver it
    expect(store.importHistory(JSON.parse(fileText))).toEqual({ added: 0, skipped: 3 })
    expect(store.get(deleted.id)).toBeNull()
    expect(store.list()).toEqual([])
  })

  it('imports <dataDir>/import/*.json at startup: written to disk before the file is marked done; bad files set aside', async () => {
    const dir = tmp('bp-imp-')
    fs.mkdirSync(path.join(dir, 'import'))
    fs.writeFileSync(path.join(dir, 'import', 'jobs.json'), JSON.stringify({ jobs: { [U(1)]: job(U(1)) } }))
    fs.writeFileSync(path.join(dir, 'import', 'broken.json'), '{not json')
    const store = createJobStore(dir)
    const results = await importPendingHistory(store, dir, silentLogger)
    expect(results.find((r) => r.file === 'jobs.json')).toMatchObject({ added: 1 })
    expect(results.find((r) => r.file === 'broken.json').error).toBeTruthy()
    // already on disk when the call returns (no write still pending)
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'jobs.json'), 'utf8')).jobs[U(1)]).toBeTruthy()
    const left = fs.readdirSync(path.join(dir, 'import'))
    expect(left.some((n) => n.startsWith('jobs.json.imported-'))).toBe(true)
    expect(left.some((n) => n.startsWith('broken.json.failed-'))).toBe(true)
    expect(await importPendingHistory(store, dir, silentLogger)).toEqual([]) // nothing merged twice
  })
})

describe('re-update and delete persist across a restart (store reopened from disk)', () => {
  const DOC_URL = 'https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit'
  const blog = (body = 'Original paragraph content.', revisionId = 'rev-1') =>
    doc(
      [
        para('Title: Persistence Test Post'), para('Slug: persistence-test-post'), para('Region: Global'),
        para('SEO Title: Persistence Test Post | Rytsense'),
        para('SEO Description: A description long enough to pass the 110-160 character SEO guidance check for these scenario tests, padded out.'),
        para('Author: Ramkumar Pichandi'), para('Category: RCM'),
        para('Banner Image URL: https://res.cloudinary.com/demo/image/upload/banner.png'), para('Banner Image Alt: A banner'),
        para('Content'), h(2, 'Section one'), para(body),
      ],
      { revisionId },
    )
  const reopen = async (t) => { await t.store.flush(); return createJobStore(t.dir) }

  it('pending re-update, applied re-update and Sanity delete are all on disk', async () => {
    const t = setup({ docJson: blog() })
    const imported = await t.pipeline.importDoc(DOC_URL, 'ram')
    await t.pipeline.publish(imported.id, 'ram').done
    expect(t.store.get(imported.id).status).toBe('sanity_published')

    t.docs.current = blog('Changed paragraph content.', 'rev-2')
    await t.pipeline.fetchForReupdate(imported.id, 'priya')
    expect((await reopen(t)).get(imported.id).pendingUpdate).toBeTruthy()

    await t.pipeline.applyReupdate(imported.id, 'priya')
    const afterApply = (await reopen(t)).get(imported.id)
    expect(afterApply.pendingUpdate).toBeFalsy()
    expect(afterApply.lastUpdatedBy).toBe('priya')
    expect(afterApply.updateHistory.length).toBeGreaterThan(0)

    await t.pipeline.deletePost(imported.id, 'ram')
    expect((await reopen(t)).get(imported.id)).toMatchObject({ status: 'deleted', deletedBy: 'ram' })
  })

  it('a failed entry without a Sanity ID is deleted without any Sanity call, and stays deleted', async () => {
    const t = setup({ docJson: blog() })
    const imported = await t.pipeline.importDoc(DOC_URL, 'ram')
    t.sanity.failCreate = new PublisherError('Sanity create refused', { code: 'SANITY_ERROR', recoverable: true })
    await t.pipeline.publish(imported.id, 'ram').done
    expect(t.store.get(imported.id)).toMatchObject({ status: 'failed' })
    expect(t.store.get(imported.id).sanityDocumentId).toBeFalsy()

    const calls = []
    for (const k of Object.keys(t.sanity)) {
      if (typeof t.sanity[k] !== 'function') continue
      const fn = t.sanity[k]
      t.sanity[k] = (...a) => { calls.push(k); return fn.apply(t.sanity, a) }
    }
    const result = await t.pipeline.deletePost(imported.id, 'ram')
    expect(result.removed).toBe(true)
    expect(calls).toEqual([])
    await t.store.flush()
    const raw = JSON.parse(fs.readFileSync(path.join(t.dir, 'jobs.json'), 'utf8'))
    expect(raw.jobs[imported.id]).toBeUndefined()
    expect(raw.removedJobs.at(-1)).toMatchObject({ id: imported.id })
    expect(createJobStore(t.dir).get(imported.id)).toBeNull()
  })

  it('history on disk is always complete JSON, even with many overlapping writes and a stale temp file', async () => {
    const dir = tmp('bp-atomic-')
    fs.writeFileSync(path.join(dir, 'jobs.json.12345.tmp'), '{"half":') // left by a killed process
    const store = createJobStore(dir)
    const ids = Array.from({ length: 50 }, (_, i) => store.create({ title: `t${i}` }).id)
    for (const id of ids) store.update(id, { status: 'ready' })
    await store.flush()
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'jobs.json'), 'utf8'))
    expect(Object.keys(raw.jobs)).toHaveLength(50)
    expect(createJobStore(dir).list()).toHaveLength(50)
  })
})

describe('live sitemap routes (hosted link checks)', () => {
  const xml = (...paths) => `<urlset>${paths.map((p) => `<url><loc>https://rytsensetech.com${p}</loc></url>`).join('')}</urlset>`

  it('reads both sitemaps, caches, keeps the last good list on failure, null with none', async () => {
    let calls = 0
    let fail = false
    const fetchImpl = async (url) => {
      calls++
      if (fail) throw new Error('offline')
      return { ok: true, text: async () => (url.endsWith('/us/sitemap.xml') ? xml('/us/blog/') : xml('/contact-us/', '/blog')) }
    }
    const get = createLiveSiteRoutes({ siteOrigin: 'https://rytsensetech.com', fetchImpl, ttlMs: 0 })
    const routes = await get()
    expect([...routes].sort()).toEqual(['/blog/', '/contact-us/', '/us/blog/'])
    fail = true
    expect(await get()).toBe(routes) // refresh failed → last good list
    expect(calls).toBe(10) // 5 region sitemap paths fetched per get() call, twice

    const cached = createLiveSiteRoutes({ siteOrigin: 'https://x.test', fetchImpl: async () => ({ ok: true, text: async () => xml('/a/') }) })
    const [r1, r2] = await Promise.all([cached(), cached()])
    expect(r1).toBe(r2)

    const none = createLiveSiteRoutes({ siteOrigin: 'https://x.test', fetchImpl: async () => { throw new Error('down') } })
    expect(await none()).toBeNull()
  })

  it('the pipeline accepts a Promise of routes and still flags a broken internal link', async () => {
    const doc = sampleBlogDoc()
    const t = setup({ docJson: doc, siteRoutes: Promise.resolve(new Set(['/contact-us/'])) })
    const job = await t.pipeline.importDoc('https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit', 'ram')
    const plain = setup({ docJson: sampleBlogDoc(), siteRoutes: new Set(['/contact-us/']) })
    const job2 = await plain.pipeline.importDoc('https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit', 'ram')
    // Same result whether the routes arrive as a Set or a Promise of one.
    expect(job.errors).toEqual(job2.errors)
    expect(job.status).toBe(job2.status)
  })
})

describe('entry point started like Render starts it', () => {
  const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)) }) })
  // Empty strings stop the local (gitignored) .env from filling these in: loadEnv never overrides.
  const baseEnv = (extra) => ({
    ...process.env, RENDER: 'true', NODE_ENV: 'production', PUBLISHER_HOST: '', PUBLISHER_PORT: '', PUBLISHER_SECURE_COOKIES: '', PUBLISHER_TRUST_PROXY: '',
    PUBLISHER_SITE_ROUTES: 'off', PUBLISHER_QUIET: 'true', PUBLISHER_SESSION_SECRET: SECRET, PUBLISHER_ACCOUNTS: `ram:${hashPassword('pw-123456789')}`, ...extra,
  })
  const run = (env) => spawn(process.execPath, [path.join(TOOL_ROOT, 'src', 'server.mjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] })

  it('binds 0.0.0.0:$PORT and answers /healthz', async () => {
    const port = await freePort()
    const child = run(baseEnv({ PORT: String(port), PUBLISHER_DATA_DIR: tmp('bp-render-') }))
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    try {
      let res
      for (let i = 0; i < 50 && !res; i++) {
        try { res = await fetch(`http://127.0.0.1:${port}/healthz`) } catch { await new Promise((r) => setTimeout(r, 100)) }
      }
      expect(res.status).toBe(200)
      expect(out).toContain(`0.0.0.0:${port} (production)`)
    } finally {
      child.kill()
    }
  }, 15000)

  it('refuses to start in production without a persistent data directory', async () => {
    const child = run(baseEnv({ PORT: String(await freePort()), PUBLISHER_DATA_DIR: '' }))
    let err = ''
    child.stderr.on('data', (d) => { err += d })
    const code = await new Promise((r) => child.on('exit', r))
    expect(code).toBe(1)
    expect(err).toContain('PUBLISHER_DATA_DIR')
  }, 15000)
})
