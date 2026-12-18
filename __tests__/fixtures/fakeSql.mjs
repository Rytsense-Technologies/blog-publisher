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
  const reservations = new Map() // key -> { owner, acquired_at, expires_at (ms) }
  let now = () => Date.now() // the database clock (NOW()); tests can move it via sql._setNow()
  const calls = []
  let failWhen = null // optional (text) => boolean, set via sql._failWhen(fn), for fault-injection tests

  function exec(text, values) {
    calls.push(text)
    if (failWhen && failWhen(text)) throw new Error('fake sql: simulated database failure')
    if (text.trim() === 'SELECT 1') {
      return [{ '?column?': 1 }]
    }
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
      // Used by scripts/cleanup-rate-limits.mjs: DELETE ... WHERE (key, window_start) IN
      // (SELECT ... WHERE window_start < $1 LIMIT $2) RETURNING key. Batch-limited and returns
      // what it deleted, matching the real query's shape.
      const [cutoff, batchSize] = values
      const matching = [...rateLimits.entries()].filter(([, row]) => row.window_start < cutoff)
      const toDelete = batchSize === undefined ? matching : matching.slice(0, batchSize)
      for (const [k] of toDelete) rateLimits.delete(k)
      return toDelete.map(([, row]) => ({ key: row.key }))
    }
    if (text.includes('INSERT INTO publisher_reservations')) {
      // One atomic statement in Postgres (INSERT … ON CONFLICT … DO UPDATE … WHERE owner = mine OR
      // expired … RETURNING owner): evaluated here in one synchronous exec(), so concurrent calls
      // are serialized the same way Postgres serializes upserts on one primary key.
      const [key, owner, secs] = values
      const cur = reservations.get(key)
      const t = now()
      if (cur && cur.owner !== owner && cur.expires_at >= t) return []
      reservations.set(key, { owner, acquired_at: cur?.owner === owner ? cur.acquired_at : t, expires_at: t + secs * 1000 })
      return [{ owner }]
    }
    if (text.includes('SELECT owner, expires_at FROM publisher_reservations')) {
      const cur = reservations.get(values[0])
      return cur ? [{ owner: cur.owner, expires_at: new Date(cur.expires_at).toISOString() }] : []
    }
    if (text.includes('UPDATE publisher_reservations')) {
      const [secs, key, owner] = values
      const cur = reservations.get(key)
      if (!cur || cur.owner !== owner) return []
      cur.expires_at = now() + secs * 1000
      return [{ owner }]
    }
    if (text.includes('DELETE FROM publisher_reservations')) {
      const [key, owner] = values
      const cur = reservations.get(key)
      if (!cur || cur.owner !== owner) return []
      reservations.delete(key)
      return [{ key }]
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
      const sorted = [...jobs.values()].sort((a, b) => b.created_at.localeCompare(a.created_at)).map((r) => ({ payload: r.payload }))
      return text.includes('LIMIT') ? sorted.slice(0, values[0]) : sorted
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
  // The real driver's sql.query(text, params) — a plain string + positional params, used by
  // scripts that build SQL as strings instead of tagged templates (schema application,
  // migrate-history.mjs's publisher_migrations lookups via the real client, the rate-limit
  // cleanup script). Routed through the same exec() dispatcher as the tagged-template path.
  sql.query = (text, params = []) => Promise.resolve(exec(text, params))
  sql._jobs = jobs
  sql._removed = removed
  sql._migrations = migrations
  sql._rateLimits = rateLimits
  sql._reservations = reservations
  sql._setNow = (fn) => { now = fn }
  sql._calls = calls
  sql._failWhen = (fn) => { failWhen = fn }
  return sql
}
