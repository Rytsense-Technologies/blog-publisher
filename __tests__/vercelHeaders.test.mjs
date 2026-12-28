/**
 * H1 regression: vercel.json's static-asset `headers` block (for /, /app.js, /styles.css —
 * served by Vercel's CDN directly, bypassing src/server/app.mjs entirely) must exist and must
 * not drift from the Node app's own SECURITY_HEADERS/HSTS_VALUE. There is no live Vercel
 * deployment to fetch real HTTP responses from, so this validates the config content itself —
 * the strongest check possible without an actual deployment.
 */
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { SECURITY_HEADERS, HSTS_VALUE } from '../src/server/app.mjs'

const REPO_ROOT = path.resolve(import.meta.dirname, '..')
const vercelConfig = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'vercel.json'), 'utf8'))

const REQUIRED_PATHS = ['/', '/app.js', '/styles.css']

// Map vercel.json's header keys to the matching key in SECURITY_HEADERS (lower-cased there).
const KEY_TO_SECURITY_HEADER = {
  'Content-Security-Policy': 'content-security-policy',
  'X-Content-Type-Options': 'x-content-type-options',
  'Referrer-Policy': 'referrer-policy',
  'X-Frame-Options': 'x-frame-options',
}

function entryFor(source) {
  return vercelConfig.headers.find((h) => h.source === source)
}

describe('vercel.json headers (H1: static assets get the same security headers as the Node app)', () => {
  it('declares a headers array', () => {
    expect(Array.isArray(vercelConfig.headers)).toBe(true)
  })

  it.each(REQUIRED_PATHS)('covers %s', (source) => {
    expect(entryFor(source)).toBeTruthy()
  })

  it.each(REQUIRED_PATHS)('%s carries every header from SECURITY_HEADERS (except cache-control) with the exact same value — no drift', (source) => {
    const entry = entryFor(source)
    const byKey = Object.fromEntries(entry.headers.map((h) => [h.key, h.value]))
    for (const [vercelKey, securityHeaderKey] of Object.entries(KEY_TO_SECURITY_HEADER)) {
      expect(byKey[vercelKey]).toBe(SECURITY_HEADERS[securityHeaderKey])
    }
  })

  it.each(REQUIRED_PATHS)('%s carries Strict-Transport-Security matching HSTS_VALUE — no drift', (source) => {
    const entry = entryFor(source)
    const byKey = Object.fromEntries(entry.headers.map((h) => [h.key, h.value]))
    expect(byKey['Strict-Transport-Security']).toBe(HSTS_VALUE)
  })

  it('the CSP string used everywhere still has its restrictive directives (sanity check against the constant itself drifting)', () => {
    const csp = SECURITY_HEADERS['content-security-policy']
    for (const directive of ["default-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "script-src 'self'"]) {
      expect(csp).toContain(directive)
    }
    // Every static-asset entry above is asserted to equal this exact string, so whatever the
    // Node app enforces, Vercel's CDN enforces identically for these three paths.
  })

  it('does not touch the existing rewrites or functions configuration', () => {
    expect(vercelConfig.rewrites).toEqual([
      { source: '/api/session', destination: '/api/index' },
      { source: '/api/login', destination: '/api/index' },
      { source: '/api/logout', destination: '/api/index' },
      { source: '/api/blog/:path*', destination: '/api/index' },
      { source: '/api/sanity/:path*', destination: '/api/index' },
      { source: '/healthz', destination: '/api/index' },
      { source: '/format', destination: '/api/index' },
    ])
    expect(vercelConfig.functions).toEqual({
      'api/index.mjs': { maxDuration: 60, includeFiles: '{config/**,DOC-FORMAT.md}', excludeFiles: '.env' },
      'api/inngest.mjs': { maxDuration: 60, includeFiles: '{config/**,DOC-FORMAT.md}', excludeFiles: '.env' },
    })
  })

  it('does not add a headers rule for /api/* paths (the function already sets these itself; avoid double-setting/conflicting)', () => {
    const apiEntries = vercelConfig.headers.filter((h) => h.source.startsWith('/api'))
    expect(apiEntries).toEqual([])
  })
})
