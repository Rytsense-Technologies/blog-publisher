// scripts/google-oauth-setup.mjs's buildAuthUrl/createCallbackHandler — CSRF state enforcement
// and XSS-safe error rendering for the one-time OAuth setup callback. No real HTTP server or
// network call: req/res are hand-rolled fakes, exchangeCode is injected.
import { describe, it, expect, vi } from 'vitest'
import { buildAuthUrl, createCallbackHandler } from '../scripts/google-oauth-setup.mjs'
import { generateState } from '../src/google/oauthState.mjs'

const REDIRECT_URI = 'http://127.0.0.1:53682/oauth2callback'

function fakeRes() {
  const res = { statusCode: null, headers: null, body: null }
  res.writeHead = (status, headers) => {
    res.statusCode = status
    res.headers = headers
    return res
  }
  res.end = (body) => {
    res.body = body ?? ''
    return res
  }
  return res
}
const fakeReq = (path) => ({ url: path })

describe('buildAuthUrl', () => {
  it('includes the state, client id, redirect uri and scope', () => {
    const url = new URL(buildAuthUrl({ clientId: 'cid', redirectUri: REDIRECT_URI, scope: 'a b', state: 'abc123' }))
    expect(url.searchParams.get('client_id')).toBe('cid')
    expect(url.searchParams.get('redirect_uri')).toBe(REDIRECT_URI)
    expect(url.searchParams.get('scope')).toBe('a b')
    expect(url.searchParams.get('state')).toBe('abc123')
    expect(url.searchParams.get('access_type')).toBe('offline')
    expect(url.searchParams.get('prompt')).toBe('consent')
  })
})

describe('createCallbackHandler — CSRF state', () => {
  it('accepts a callback with the correct state and exchanges the code', async () => {
    const state = generateState()
    const exchangeCode = vi.fn(async (code) => ({ refresh_token: `rt-for-${code}` }))
    const onResult = vi.fn()
    const handler = createCallbackHandler({ redirectUri: REDIRECT_URI, state, exchangeCode, onResult })
    await handler(fakeReq(`/oauth2callback?code=abc&state=${state}`), fakeRes())
    expect(exchangeCode).toHaveBeenCalledWith('abc')
    expect(onResult).toHaveBeenCalledWith({ type: 'success', tokens: { refresh_token: 'rt-for-abc' } })
  })

  it('rejects a callback with no state at all — never exchanges the code', async () => {
    const state = generateState()
    const exchangeCode = vi.fn()
    const onResult = vi.fn()
    const handler = createCallbackHandler({ redirectUri: REDIRECT_URI, state, exchangeCode, onResult })
    const res = fakeRes()
    await handler(fakeReq('/oauth2callback?code=abc'), res)
    expect(exchangeCode).not.toHaveBeenCalled()
    expect(onResult).toHaveBeenCalledWith({ type: 'rejected', reason: 'missing or invalid state' })
    expect(res.statusCode).toBe(400)
  })

  it('rejects a callback with the wrong state — never exchanges the code', async () => {
    const state = generateState()
    const wrongState = generateState()
    const exchangeCode = vi.fn()
    const onResult = vi.fn()
    const handler = createCallbackHandler({ redirectUri: REDIRECT_URI, state, exchangeCode, onResult })
    await handler(fakeReq(`/oauth2callback?code=abc&state=${wrongState}`), fakeRes())
    expect(exchangeCode).not.toHaveBeenCalled()
    expect(onResult).toHaveBeenCalledWith({ type: 'rejected', reason: 'missing or invalid state' })
  })

  it('rejects a second callback that replays the same (otherwise valid) state', async () => {
    const state = generateState()
    const exchangeCode = vi.fn(async () => ({ refresh_token: 'rt' }))
    const onResult = vi.fn()
    const handler = createCallbackHandler({ redirectUri: REDIRECT_URI, state, exchangeCode, onResult })
    await handler(fakeReq(`/oauth2callback?code=first&state=${state}`), fakeRes())
    await handler(fakeReq(`/oauth2callback?code=second&state=${state}`), fakeRes())
    expect(exchangeCode).toHaveBeenCalledTimes(1)
    expect(exchangeCode).toHaveBeenCalledWith('first')
    expect(onResult).toHaveBeenNthCalledWith(2, { type: 'rejected', reason: 'state already used' })
  })

  it('ignores requests to any path other than the callback path, without touching state', async () => {
    const state = generateState()
    const exchangeCode = vi.fn()
    const onResult = vi.fn()
    const handler = createCallbackHandler({ redirectUri: REDIRECT_URI, state, exchangeCode, onResult })
    const res = fakeRes()
    await handler(fakeReq('/favicon.ico'), res)
    expect(res.statusCode).toBe(404)
    expect(onResult).not.toHaveBeenCalled()
    // The real callback (with the correct state) must still work afterward.
    const onResult2 = vi.fn()
    const handler2 = createCallbackHandler({ redirectUri: REDIRECT_URI, state, exchangeCode, onResult: onResult2 })
    await handler2(fakeReq(`/oauth2callback?code=abc&state=${state}`), fakeRes())
    expect(onResult2).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }))
  })
})

describe('createCallbackHandler — XSS-safe error rendering', () => {
  it('escapes an attacker-controlled error value before interpolating it into the HTML response', async () => {
    const state = generateState()
    const onResult = vi.fn()
    const handler = createCallbackHandler({ redirectUri: REDIRECT_URI, state, exchangeCode: vi.fn(), onResult })
    const payload = '<script>alert(1)</script>'
    const res = fakeRes()
    await handler(fakeReq(`/oauth2callback?state=${state}&error=${encodeURIComponent(payload)}`), res)
    expect(res.body).not.toContain('<script>')
    expect(res.body).toContain('&lt;script&gt;')
    expect(onResult).toHaveBeenCalledWith({ type: 'error', error: payload })
  })

  it('a malformed callback with no state at all cannot trigger the error page either (CSRF + XSS share the same gate)', async () => {
    const state = generateState()
    const onResult = vi.fn()
    const handler = createCallbackHandler({ redirectUri: REDIRECT_URI, state, exchangeCode: vi.fn(), onResult })
    const res = fakeRes()
    await handler(fakeReq(`/oauth2callback?error=${encodeURIComponent('<img src=x onerror=alert(1)>')}`), res)
    expect(res.body).not.toMatch(/Google reported an error/)
    expect(onResult).toHaveBeenCalledWith({ type: 'rejected', reason: 'missing or invalid state' })
  })
})

describe('createCallbackHandler — missing code', () => {
  it('reports missing-code when state is valid but no code is present', async () => {
    const state = generateState()
    const onResult = vi.fn()
    const handler = createCallbackHandler({ redirectUri: REDIRECT_URI, state, exchangeCode: vi.fn(), onResult })
    await handler(fakeReq(`/oauth2callback?state=${state}`), fakeRes())
    expect(onResult).toHaveBeenCalledWith({ type: 'missing-code' })
  })
})
