/**
 * Hand-rolled stand-in for @neondatabase/serverless's `neon()` tagged-template function, used by
 * neonStore.test.mjs and migrateHistory.test.mjs. Executes each query eagerly against an
 * in-memory table, dispatched by recognizing the fixed query shapes src/jobs/neonStore.mjs and
 * scripts/migrate-history.mjs actually issue — not a real SQL engine. `.transaction()` just
 * awaits the (already-run) queries given to it; real Postgres transactional atomicity is trusted,
 * not re-tested here.
 */
export function createFakeSql() {
  const jobs = new Map() // id -> { id, status, created_at, updated_at, payload }
  const removed = [] // { id, removed_at, payload }
  const migrations = new Map() // source_key -> { sha256, imported_at, jobs_imported, removed_jobs_imported }
  const rateLimits = new Map() // "key|window_start" -> { key, window_start, count }
  const calls = []
  let failWhen = null // optional (text) => boolean, set via sql._failWhen(fn), for fault-injection tests

  function exec(text, values) {
    calls.push(text)
    if (failWhen && failWhen(text)) throw new Error('fake sql: simulated database failure')
    if (text.includes('INSERT INTO publisher_rate_limits')) {
      // The real query is a single atomic statement (INSERT ... ON CONFLICT ... DO UPDATE ...
      // RETURNING) — read-modify-write happens in this one exec() call, with no `await` in
      // between, so "concurrent" calls to this branch are inherently serialized the same way a
      // single Postgres statement on one row is. See the test file for what that does and does
      // not prove.
      const [key, window_start] = values
      const k = `${key}|${window_start}`
      const existing = rateLimits.get(k)
      const count = existing ? existing.count + 1 : 1
      rateLimits.set(k, { key, window_start, count })
      return [{ count }]
    }
    if (text.includes('DELETE FROM publisher_rate_limits')) {
      const [cutoff] = values
      for (const [k, row] of rateLimits) if (row.window_start < cutoff) rateLimits.delete(k)
      return []
    }
    if (text.includes('INSERT INTO publisher_jobs')) {
      const [id, status, created_at, updated_at, payload] = values
      jobs.set(id, { id, status, created_at, updated_at, payload: JSON.parse(payload) })
      return []
    }
    if (text.includes('UPDATE publisher_jobs') && text.includes('status = ANY')) {
      const [payload, status, updated_at, id, allowed] = values
      const row = jobs.get(id)
      if (!row || !allowed.includes(row.status)) return []
      jobs.set(id, { ...row, payload: JSON.parse(payload), status, updated_at })
      return [{ payload: JSON.parse(payload) }]
    }
    if (text.includes('UPDATE publisher_jobs') && text.includes('status = ') && !text.includes('ANY')) {
      const [payload, status, updated_at, id] = values
      const row = jobs.get(id)
      if (!row) return []
      jobs.set(id, { ...row, payload: JSON.parse(payload), status, updated_at })
      return []
    }
    if (text.includes('UPDATE publisher_jobs')) {
      const [payload, updated_at, id] = values
      const row = jobs.get(id)
      if (!row) return []
      jobs.set(id, { ...row, payload: JSON.parse(payload), updated_at })
      return []
    }
    if (text.includes('SELECT payload FROM publisher_jobs WHERE id =')) {
      const row = jobs.get(values[0])
      return row ? [{ payload: row.payload }] : []
    }
    if (text.includes('SELECT payload FROM publisher_jobs ORDER BY')) {
      return [...jobs.values()].sort((a, b) => b.created_at.localeCompare(a.created_at)).map((r) => ({ payload: r.payload }))
    }
    if (text.includes('SELECT 1 FROM publisher_jobs WHERE id =')) {
      return jobs.has(values[0]) ? [{ '?column?': 1 }] : []
    }
    if (text.includes('SELECT 1 FROM publisher_removed_jobs WHERE id =') && text.includes('removed_at =')) {
      return removed.some((r) => r.id === values[0] && r.removed_at === values[1]) ? [{ '?column?': 1 }] : []
    }
    if (text.includes('SELECT 1 FROM publisher_removed_jobs WHERE id =')) {
      return removed.some((r) => r.id === values[0]) ? [{ '?column?': 1 }] : []
    }
    if (text.includes('DELETE FROM publisher_jobs WHERE id =')) {
      jobs.delete(values[0])
      return []
    }
    if (text.includes('INSERT INTO publisher_removed_jobs')) {
      const [id, removed_at, payload] = values
      removed.push({ id, removed_at, payload: JSON.parse(payload) })
      return []
    }
    if (text.includes('DELETE FROM publisher_removed_jobs WHERE (id, removed_at) NOT IN')) {
      removed.sort((a, b) => b.removed_at.localeCompare(a.removed_at))
      removed.splice(500)
      return []
    }
    if (text.includes('SELECT sha256, jobs_imported, removed_jobs_imported, imported_at FROM publisher_migrations')) {
      const row = migrations.get(values[0])
      return row ? [row] : []
    }
    if (text.includes('INSERT INTO publisher_migrations')) {
      const [source_key, sha256, jobs_imported, removed_jobs_imported] = values
      migrations.set(source_key, { sha256, imported_at: new Date().toISOString(), jobs_imported, removed_jobs_imported })
      return []
    }
    throw new Error(`fake sql: unrecognized query: ${text}`)
  }

  function sql(strings, ...values) {
    return Promise.resolve(exec(strings.join('?'), values))
  }
  sql.transaction = async (queries) => Promise.all(queries)
  sql._jobs = jobs
  sql._removed = removed
  sql._migrations = migrations
  sql._rateLimits = rateLimits
  sql._calls = calls
  sql._failWhen = (fn) => { failWhen = fn }
  return sql
}
