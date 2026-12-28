import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import http from 'node:http'
import { assertSafeUrl, isBlockedAddress, sniffImage, imageDimensions } from '../src/images/safeFetch.mjs'
import { hashPassword, verifyPassword, createAuth } from '../src/server/auth.mjs'
import { createApp } from '../src/server/app.mjs'
import { redact } from '../src/util/misc.mjs'
import { parseEnvFile } from '../src/config.mjs'
import { silentLogger } from '../src/util/log.mjs'
import { setup } from './fixtures/mocks.mjs'
import { sampleBlogDoc } from './fixtures/docs.mjs'

describe('image download safety (SSRF)', () => {
  it('blocks private, loopback, link-local and metadata addresses', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.5.4', '192.168.1.1', '169.254.169.254', '0.0.0.0', '100.64.0.1', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1']) {
      expect(isBlockedAddress(ip), ip).toBe(true)
    }
    for (const ip of ['8.8.8.8', '142.250.72.14', '2607:f8b0:4005:80b::200e']) expect(isBlockedAddress(ip), ip).toBe(false)
  })

  it('refuses unsafe URL shapes before any request', () => {
    for (const bad of ['http://example.com/a.png', 'ftp://example.com/a.png', 'https://user:pw@example.com/a.png', 'https://example.com:8443/a.png',
      'https://localhost/a.png', 'https://127.0.0.1/a.png', 'https://[::1]/a.png', 'https://169.254.169.254/latest/meta-data', 'https://printer.local/a.png', 'file:///etc/passwd']) {
      expect(() => assertSafeUrl(bad), bad).toThrow()
    }
    expect(assertSafeUrl('https://res.cloudinary.com/x/a.png').hostname).toBe('res.cloudinary.com')
  })

  it('identifies images from bytes and rejects everything else', () => {
    const png = Buffer.alloc(32)
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png)
    png.writeUInt32BE(1200, 16)
    png.writeUInt32BE(630, 20)
    expect(sniffImage(png)).toEqual({ mime: 'image/png', ext: 'png' })
    expect(imageDimensions(png, 'image/png')).toEqual({ width: 1200, height: 630 })
    expect(sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBeNull()
    expect(sniffImage(Buffer.from('<html><body>not an image</body></html>'))).toBeNull()
    expect(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]))).toEqual({ mime: 'image/jpeg', ext: 'jpg' })
  })
})

describe('secrets', () => {
  it('redacts keys and tokens from logs', () => {
    const out = redact('key -----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY----- token skAbCdEfGhIjKlMnOpQrStUvWxYz012345 Bearer abc.def ghp_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789 github_pat_11ABCDEFG0123456789_abcdefghijklmnop')
    expect(out).not.toMatch(/abc\n|skAbCdEf|abc\.def|ghp_AbCd|github_pat_11/)
  })
  it('redacts the credentials in a Neon/Postgres DATABASE_URL, keeping the host visible', () => {
    const out = redact('postgres://neondb_owner:AbCdEf123Secret@ep-cool-river-123.aws.neon.tech/neondb?sslmode=require')
    expect(out).not.toContain('AbCdEf123Secret')
    expect(out).not.toContain('neondb_owner')
    expect(out).toContain('postgres://[redacted]@ep-cool-river-123.aws.neon.tech/neondb')
  })
  it('redacts a Google OAuth refresh token (1//...)', () => {
    const out = redact('saved GOOGLE_OAUTH_REFRESH_TOKEN=1//09AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-ABCDEFGHIJKLMNOPQRSTUVWX to disk')
    expect(out).not.toContain('1//09AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-ABCDEFGHIJKLMNOPQRSTUVWX')
    expect(out).toContain('[redacted]')
  })
  it('redacts a Google OAuth client secret (GOCSPX-...)', () => {
    const out = redact('client_secret=GOCSPX-AbCdEfGhIjKlMnOpQrStUvWxYz01 in the request body')
    expect(out).not.toContain('GOCSPX-AbCdEfGhIjKlMnOpQrStUvWxYz01')
    expect(out).toContain('[redacted]')
  })
  it('parses .env values with quotes and \\n escapes', () => {
    expect(parseEnvFile('A=1\n# c\nB="x\\ny"\nC=\'q\'\nD=scrypt$a$b')).toEqual({ A: '1', B: 'x\ny', C: 'q', D: 'scrypt$a$b' })
  })
})

describe('dashboard authentication', () => {
  it('hashes and verifies passwords', () => {
    const h = hashPassword('correct horse battery')
    expect(verifyPassword('correct horse battery', h)).toBe(true)
    expect(verifyPassword('wrong', h)).toBe(false)
  })
})

describe('HTTP API', () => {
  let server
  let base
  let t
  const secret = 'x'.repeat(40)
  beforeAll(async () => {
    t = setup({ docJson: sampleBlogDoc() })
    const auth = createAuth({ accounts: `ram:${hashPassword('a-long-password-1')}`, sessionSecret: secret, secureCookies: false })
    const config = { ...t.config, google: { oauthClientId: 'x', oauthClientSecret: 'y', oauthRefreshToken: 'z' }, sanity: { token: 't' }, sessionSecret: secret, accounts: 'ram:x' }
    server = http.createServer(createApp({ config, auth, pipeline: t.pipeline, store: t.store, docs: t.docs, logger: silentLogger }))
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${server.address().port}`
  })
  afterAll(() => server.close())

  const post = (path, body, headers = {}) =>
    fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-publisher-request': '1', ...headers }, body: JSON.stringify(body) })

  it('serves the dashboard with a strict CSP', async () => {
    const res = await fetch(base + '/')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-security-policy')).toMatch(/script-src 'self'/)
  })

  it('does not list unset server settings to someone who is not signed in', async () => {
    const auth = createAuth({ accounts: `ram:${hashPassword('a-long-password-1')}`, sessionSecret: secret, secureCookies: false })
    const config = { ...t.config, google: { oauthClientId: 'x', oauthClientSecret: 'y', oauthRefreshToken: 'z' }, sanity: { token: '' }, sessionSecret: secret, accounts: 'ram:x' }
    const s2 = http.createServer(createApp({ config, auth, pipeline: t.pipeline, store: t.store, docs: t.docs, logger: silentLogger }))
    await new Promise((r) => s2.listen(0, '127.0.0.1', r))
    const b2 = `http://127.0.0.1:${s2.address().port}`
    try {
      expect((await (await fetch(b2 + '/api/session')).json()).missingSettings).toEqual([])
      const login = await fetch(b2 + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-publisher-request': '1' }, body: JSON.stringify({ name: 'ram', password: 'a-long-password-1' }) })
      const cookie = login.headers.get('set-cookie').split(';')[0]
      expect((await (await fetch(b2 + '/api/session', { headers: { cookie } })).json()).missingSettings).toContain('SANITY_WRITE_TOKEN')
    } finally {
      s2.close()
    }
  })

  it('requires sign-in for blog APIs', async () => {
    expect((await fetch(base + '/api/blog/history')).status).toBe(401)
    expect((await post('/api/blog/import', { url: 'x' })).status).toBe(401)
  })

  it('refuses POSTs without the request header or from another origin', async () => {
    expect((await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(403)
    expect((await post('/api/login', {}, { origin: 'https://evil.example' })).status).toBe(403)
  })

  it('rejects wrong passwords and accepts the right one', async () => {
    expect((await post('/api/login', { name: 'ram', password: 'nope' })).status).toBe(401)
    const ok = await post('/api/login', { name: 'RAM', password: 'a-long-password-1' })
    expect(ok.status).toBe(200)
    const cookie = ok.headers.get('set-cookie')
    expect(cookie).toMatch(/HttpOnly; SameSite=Strict/)
    const session = cookie.split(';')[0]

    const imp = await post('/api/blog/import', { url: 'https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit' }, { cookie: session })
    expect(imp.status).toBe(201)
    const job = await imp.json()
    expect(job.status).toBe('ready')

    const hist = await (await fetch(base + '/api/blog/history', { headers: { cookie: session } })).json()
    expect(hist.jobs[0]).toMatchObject({ id: job.id, slug: 'ai-radiology-billing-guide', region: 'us', status: 'ready' })
    const body = JSON.stringify(hist)
    expect(body).not.toMatch(/a-long-password|scrypt\$/)

    const st = await fetch(`${base}/api/blog/${job.id}/status`, { headers: { cookie: session } })
    expect((await st.json()).stages.fetch.state).toBe('done')

    const bad = await post('/api/blog/import', { url: 'https://evil.com/x' }, { cookie: session })
    expect(bad.status).toBe(400)
    expect((await bad.json()).error).toMatch(/docs.google.com/)
  })

  it('rejects a tampered session cookie', async () => {
    const forged = `bp_session=${Buffer.from(JSON.stringify({ u: 'ram', exp: Date.now() + 1e6 })).toString('base64url')}.AAAA`
    expect((await fetch(base + '/api/blog/history', { headers: { cookie: forged } })).status).toBe(401)
  })

  it('rate-limits login attempts', async () => {
    let last
    for (let i = 0; i < 12; i++) last = await post('/api/login', { name: 'x', password: 'y' })
    expect(last.status).toBe(429)
  })
})
