/**
 * Safety gate for the real-database integration suite (neonIntegration.test.mjs). Pure and
 * synchronous — no connection is opened here — so it can be unit-tested on its own without any
 * database at all (see testDatabaseSafety.test.mjs).
 *
 * Rules (H3):
 *  - Never fall back to DATABASE_URL: TEST_DATABASE_URL must be set and must not equal it.
 *  - Refuse anything that doesn't clearly look like a disposable test database, unless the
 *    operator explicitly overrides with TEST_DATABASE_ALLOW_UNSAFE=true.
 */

/** Returns { run: false, reason } without a database name to check, or throws for anything unsafe. */
export function checkTestDatabaseUrl({ testUrl, productionUrl, allowUnsafe = false } = {}) {
  if (!testUrl) return { run: false, reason: 'TEST_DATABASE_URL is not set' }

  if (productionUrl && testUrl === productionUrl) {
    throw new Error(
      'TEST_DATABASE_URL is identical to DATABASE_URL. Refusing to run the integration suite — ' +
        'it performs destructive cleanup and must never point at the production database.',
    )
  }

  let dbName
  try {
    dbName = new URL(testUrl).pathname.replace(/^\//, '')
  } catch {
    throw new Error('TEST_DATABASE_URL could not be parsed as a connection string (expected postgres://user:pass@host/dbname).')
  }

  const looksLikeTest = /test/i.test(dbName)
  if (!looksLikeTest && !allowUnsafe) {
    throw new Error(
      `TEST_DATABASE_URL's database name ("${dbName}") doesn't contain "test" — refusing to run destructive ` +
        'integration tests against it in case this is a real database. If this really is a disposable ' +
        'test database, set TEST_DATABASE_ALLOW_UNSAFE=true to override.',
    )
  }

  return { run: true, dbName }
}
