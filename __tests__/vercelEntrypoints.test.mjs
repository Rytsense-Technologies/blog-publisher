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

describe('/healthz (M1: Neon mode runs a real, bounded connectivity check instead of always reporting ok)', () => {
  let server
  let base
  afterEach(() => server?.close())

  async function start(dataDir, storeOverrides = {}, logger = silentLogger) {
    const t = setup({ docJson: sampleBlogDoc() })
    Object.assign(t.store, storeOverrides)
    const auth = createAuth({ accounts: `ram:${hashPassword('a-long-password-1')}`, sessionSecret: 'q'.repeat(40), secureCookies: false })
    const config = { ...t.config, dataDir, google: {}, sanity: {} }
    server = http.createServer(createApp({ config, auth, pipeline: t.pipeline, store: t.store, docs: t.docs, logger }))
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${server.address().port}`
  }

  it('JSON-store mode (unchanged): 503 for an unwritable dataDir', async () => {
    await start('/no/such/unwritable/path')
    expect((await fetch(`${base}/healthz`)).status).toBe(503)
  })

  it('Neon-store mode: 200 when ping() succeeds, regardless of any local dataDir', async () => {
    await withEnv({ PUBLISHER_STORE: 'neon' }, async () => {
      await start('/no/such/unwritable/path', { ping: async () => {} })
      const res = await fetch(`${base}/healthz`)
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ status: 'ok' })
    })
  })

  it('Neon-store mode: 503 when ping() rejects (database unreachable or misconfigured), and the body never leaks the error', async () => {
    await withEnv({ PUBLISHER_STORE: 'neon' }, async () => {
      await start('/tmp', {
        ping: async () => {
          throw new Error('connection refused to postgres://neondb_owner:ASecret123@ep-host.neon.tech/neondb')
        },
      })
      const res = await fetch(`${base}/healthz`)
      expect(res.status).toBe(503)
      const text = await res.text()
      expect(text).toBe('{"status":"database-unavailable"}')
      expect(text).not.toMatch(/ASecret123|neondb_owner|connection refused/)
    })
  })

  // The bounded timeout itself lives inside createNeonJobStore()'s ping() (store.ping is a
  // dependency health() just awaits — it has no timeout of its own), so that's unit-tested
  // directly against it in neonStore.test.mjs rather than here: mocking store.ping() to hang at
  // this HTTP level would bypass the real timeout logic entirely and just hang this test too.
  // What IS tested here (above) is the half that's actually app.mjs's responsibility: whatever
  // error store.ping() eventually produces — including a real timeout — is handled as 503
  // without leaking details, never left to propagate as a 500 or an unhandled rejection.

  describe('M-2: a Neon ping failure is logged server-side (redacted), without changing the minimal HTTP response', () => {
    function collectingLogger() {
      const entries = { info: [], warn: [], error: [] }
      return {
        entries,
        info: (msg, meta) => entries.info.push({ msg, meta }),
        warn: (msg, meta) => entries.warn.push({ msg, meta }),
        error: (msg, meta) => entries.error.push({ msg, meta }),
      }
    }

    it('logs a concise, redacted diagnostic on failure, while the HTTP response stays exactly minimal', async () => {
      const logger = collectingLogger()
      await withEnv({ PUBLISHER_STORE: 'neon' }, async () => {
        await start(
          '/tmp',
          { ping: async () => { throw new Error('connection refused to postgres://neondb_owner:ASecret123@ep-host.neon.tech/neondb') } },
          logger,
        )
        const res = await fetch(`${base}/healthz`)
        expect(res.status).toBe(503)
        expect(await res.text()).toBe('{"status":"database-unavailable"}')
      })

      expect(logger.entries.error).toHaveLength(1)
      expect(logger.entries.error[0].msg).toBe('neon health check failed')
      const logged = JSON.stringify(logger.entries.error[0])
      expect(logged).toContain('[redacted]') // the credential was replaced, not just hidden from the HTTP response
      expect(logged).not.toContain('ASecret123')
      expect(logged).not.toContain('neondb_owner')
    })

    it('never logs a private key, even if the underlying error message happened to carry one', async () => {
      const logger = collectingLogger()
      await withEnv({ PUBLISHER_STORE: 'neon' }, async () => {
        await start(
          '/tmp',
          { ping: async () => { throw new Error('auth failed with key -----BEGIN PRIVATE KEY-----\nMIIBogIBAAJCAM==\n-----END PRIVATE KEY-----') } },
          logger,
        )
        await fetch(`${base}/healthz`)
      })
      const logged = JSON.stringify(logger.entries.error)
      expect(logged).not.toContain('MIIBogIBAAJCAM==')
    })

    it('logs nothing on success', async () => {
      const logger = collectingLogger()
      await withEnv({ PUBLISHER_STORE: 'neon' }, async () => {
        await start('/tmp', { ping: async () => {} }, logger)
        await fetch(`${base}/healthz`)
      })
      expect(logger.entries.error).toHaveLength(0)
    })

    it('JSON-store mode still logs nothing on a storage failure — M-2 only adds logging to the Neon path', async () => {
      const logger = collectingLogger()
      await start('/no/such/unwritable/path', {}, logger) // PUBLISHER_STORE not set to neon — JSON-store path
      const res = await fetch(`${base}/healthz`)
      expect(res.status).toBe(503)
      expect(logger.entries.error).toHaveLength(0)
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
