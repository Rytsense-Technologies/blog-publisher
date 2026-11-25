/**
 * Vercel-specific wiring that isn't exercised by the rest of the suite (which always runs
 * against the local JSON store): which store gets picked, and that /healthz no longer depends
 * on a local filesystem once the Neon store is active. The actual api/index.mjs and
 * api/inngest.mjs entrypoints are thin bootstraps over already-tested pieces (createApp,
 * createPipeline, createInngestFunctions) and are exercised by a real cold-start + /healthz
 * invocation outside the test suite (see the batch notes); importing them here would require a
 * live DATABASE_URL and Google/Sanity config, which the rest of this suite deliberately avoids.
 */
import { describe, it, expect, afterEach } from 'vitest'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { useNeonStore, createStore } from '../src/jobs/storeFactory.mjs'
import { getConfig, productionProblems } from '../src/config.mjs'
import { createApp } from '../src/server/app.mjs'
import { createAuth, hashPassword } from '../src/server/auth.mjs'
import { silentLogger } from '../src/util/log.mjs'
import { setup } from './fixtures/mocks.mjs'
import { sampleBlogDoc } from './fixtures/docs.mjs'

const ENV_KEYS = ['PUBLISHER_STORE', 'VERCEL', 'DATABASE_URL']
function withEnv(vars, fn) {
  const prev = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  Object.assign(process.env, vars)
  return Promise.resolve(fn()).finally(() => {
    for (const k of ENV_KEYS) {
      if (prev[k] === undefined) delete process.env[k]
      else process.env[k] = prev[k]
    }
  })
}

describe('useNeonStore()', () => {
  it('defaults to the JSON store (local, Render — unchanged)', () => {
    expect(useNeonStore({})).toBe(false)
  })
  it('switches to Neon on Vercel', () => {
    expect(useNeonStore({ VERCEL: '1' })).toBe(true)
  })
  it('switches to Neon when explicitly selected, even locally', () => {
    expect(useNeonStore({ PUBLISHER_STORE: 'neon' })).toBe(true)
  })
  it('PUBLISHER_STORE=json always wins, even on Vercel (an explicit local override)', () => {
    expect(useNeonStore({ VERCEL: '1', PUBLISHER_STORE: 'json' })).toBe(false)
  })
})

describe('createStore()', () => {
  it('returns the synchronous JSON store by default', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-storefactory-'))
    const store = createStore({ dataDir: dir }, {})
    expect(store.list()).not.toBeInstanceOf(Promise) // synchronous JSON store
  })
  it('selects the Neon store (an async interface) when DATABASE_URL + the Neon flag are set', () => {
    const store = createStore({}, { PUBLISHER_STORE: 'neon', DATABASE_URL: 'postgres://user:pass@host/db' })
    const result = store.list() // never awaited — this is a bogus host, just checking the shape
    expect(result).toBeInstanceOf(Promise)
    result.catch(() => {}) // the underlying fetch to "host" will reject; don't let it go unhandled
  })
  it('throws a clear error, not a silent fallback, when Neon is selected but DATABASE_URL is missing', () => {
    expect(() => createStore({}, { PUBLISHER_STORE: 'neon' })).toThrow(/DATABASE_URL/)
  })
})

describe('/healthz does not depend on a local filesystem once the Neon store is active', () => {
  let server
  let base
  afterEach(() => server?.close())

  async function start(dataDir) {
    const t = setup({ docJson: sampleBlogDoc() })
    const auth = createAuth({ accounts: `ram:${hashPassword('a-long-password-1')}`, sessionSecret: 'q'.repeat(40), secureCookies: false })
    const config = { ...t.config, dataDir, google: {}, sanity: {} }
    server = http.createServer(createApp({ config, auth, pipeline: t.pipeline, store: t.store, docs: t.docs, logger: silentLogger }))
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${server.address().port}`
  }

  it('is 503 for an unwritable dataDir with the JSON store (unchanged behaviour)', async () => {
    await start('/no/such/unwritable/path')
    expect((await fetch(`${base}/healthz`)).status).toBe(503)
  })

  it('is 200 for the same unwritable dataDir once PUBLISHER_STORE=neon is set — nothing on disk is checked', async () => {
    await withEnv({ PUBLISHER_STORE: 'neon' }, async () => {
      await start('/no/such/unwritable/path')
      expect((await fetch(`${base}/healthz`)).status).toBe(200)
    })
  })
})

describe('productionProblems() on Vercel: DATABASE_URL / INNGEST_EVENT_KEY / INNGEST_SIGNING_KEY are required', () => {
  const SECRET = 't'.repeat(40)
  const completeEnv = { VERCEL: '1', PUBLISHER_HOST: '0.0.0.0', PUBLISHER_SECURE_COOKIES: 'true', PUBLISHER_SESSION_SECRET: SECRET, PUBLISHER_ACCOUNTS: 'ram:x' }

  it('flags all three when missing', () => {
    const config = getConfig(completeEnv)
    const problems = productionProblems(config, completeEnv).join('\n')
    expect(problems).toContain('DATABASE_URL')
    expect(problems).toContain('INNGEST_EVENT_KEY')
    expect(problems).toContain('INNGEST_SIGNING_KEY')
  })

  it('passes once everything (including the Vercel-only vars) is set', () => {
    const env = { ...completeEnv, DATABASE_URL: 'postgres://user:pass@host/db', INNGEST_EVENT_KEY: 'x', INNGEST_SIGNING_KEY: 'y' }
    const config = getConfig(env)
    expect(productionProblems(config, env)).toEqual([])
  })

  it('does NOT require Inngest/Neon vars for a Render deployment (Render stays fully supported, unaffected by Vercel)', () => {
    const env = { RENDER: 'true', PUBLISHER_HOST: '0.0.0.0', PUBLISHER_DATA_DIR: '/var/data', PUBLISHER_SECURE_COOKIES: 'true', PUBLISHER_SESSION_SECRET: SECRET, PUBLISHER_ACCOUNTS: 'ram:x' }
    const config = getConfig(env)
    expect(productionProblems(config, env)).toEqual([])
  })
})
