import { describe, it, expect } from 'vitest'
import { checkTestDatabaseUrl } from './fixtures/testDatabaseSafety.mjs'

describe('checkTestDatabaseUrl (the integration suite\'s safety gate)', () => {
  it('reports "not configured to run" when TEST_DATABASE_URL is absent, without throwing', () => {
    expect(checkTestDatabaseUrl({ testUrl: undefined, productionUrl: 'postgres://x/y' })).toEqual({ run: false, reason: 'TEST_DATABASE_URL is not set' })
  })

  it('refuses when TEST_DATABASE_URL is identical to DATABASE_URL — never falls back to production', () => {
    const url = 'postgres://user:pass@host/neondb'
    expect(() => checkTestDatabaseUrl({ testUrl: url, productionUrl: url })).toThrow(/identical to DATABASE_URL/)
  })

  it('refuses a database name that does not look like a test database', () => {
    expect(() => checkTestDatabaseUrl({ testUrl: 'postgres://user:pass@host/neondb', productionUrl: 'postgres://other/thing' })).toThrow(/doesn't contain "test"/)
  })

  it('allows a database name containing "test" (case-insensitive)', () => {
    expect(checkTestDatabaseUrl({ testUrl: 'postgres://user:pass@host/blog_publisher_TEST', productionUrl: 'postgres://other/thing' })).toMatchObject({ run: true, dbName: 'blog_publisher_TEST' })
  })

  it('an explicit override allows a non-"test"-named database, but only when set', () => {
    const opts = { testUrl: 'postgres://user:pass@host/some_db', productionUrl: 'postgres://other/thing' }
    expect(() => checkTestDatabaseUrl(opts)).toThrow()
    expect(checkTestDatabaseUrl({ ...opts, allowUnsafe: true })).toMatchObject({ run: true, dbName: 'some_db' })
  })

  it('refuses a connection string that cannot be parsed as a URL', () => {
    expect(() => checkTestDatabaseUrl({ testUrl: 'not-a-connection-string', productionUrl: null })).toThrow(/could not be parsed/)
  })

  it('works with no productionUrl at all (e.g. DATABASE_URL unset) as long as the name looks like a test database', () => {
    expect(checkTestDatabaseUrl({ testUrl: 'postgres://user:pass@host/test_db', productionUrl: undefined })).toMatchObject({ run: true })
  })
})
