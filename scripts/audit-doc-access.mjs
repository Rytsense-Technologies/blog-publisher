#!/usr/bin/env node
/**
 * READ-ONLY audit: for every job that has a documentId (a generated/linked Google Doc), checks
 * whether the OAuth-connected Google account can still open it — the migration risk flagged in
 * the OAuth-migration review: a Doc shared only with the old service account is not
 * automatically visible to the new OAuth account.
 *
 * It only ever calls store.list() and docs.getDocument(). It never writes to the store, never
 * touches Sanity, and never creates, updates or deletes any Doc or Drive folder.
 *
 * It runs only against the Neon job store, selected explicitly, and only with explicit approval:
 *
 *   PUBLISHER_STORE=neon DATABASE_URL=postgres://... AUDIT_CONFIRM=yes node scripts/audit-doc-access.mjs
 *
 * Anything else — PUBLISHER_STORE=json, unset or any other value (even with VERCEL=1), a missing
 * or non-PostgreSQL DATABASE_URL, or no AUDIT_CONFIRM=yes — is refused before any store or
 * Google client is created. The database URL is never printed.
 *
 * Output contains internal job metadata — job ids, titles and statuses — so that inaccessible
 * Docs can be found and fixed. Treat it as internal; do not paste it anywhere public. It never
 * contains Doc contents, tokens, client secrets or the database URL.
 */
import { fileURLToPath } from 'node:url'
import { loadEnv, getConfig } from '../src/config.mjs'
import { createDocsClient } from '../src/google/docsClient.mjs'
import { createStore } from '../src/jobs/storeFactory.mjs'
import { redact } from '../src/util/misc.mjs'

// Covered here rather than by redact(): bare Google access tokens, OAuth fields in JSON or form
// bodies, and whole database URLs (redact() keeps a PostgreSQL URL's host visible).
const EXTRA_PATTERNS = [
  [/postgres(?:ql)?:\/\/\S+/gi, '[database url]'],
  [/\bya29\.[A-Za-z0-9._-]+/g, '[redacted]'],
  [/("?\b(?:access_token|refresh_token|client_secret|id_token|code)"?\s*[:=]\s*"?)[^"&\s,}]+/gi, '$1[redacted]'],
]

/**
 * Makes error text safe to print. `secrets` are exact values to remove as well (the configured
 * database URL and its password, OAuth client secret and refresh token), for formats no pattern
 * recognises.
 */
export function safeMessage(text, secrets = []) {
  let out = String(text ?? '')
  for (const s of secrets) if (typeof s === 'string' && s.length >= 4) out = out.split(s).join('[redacted]')
  for (const [re, replacement] of EXTRA_PATTERNS) out = out.replace(re, replacement)
  return redact(out)
}

/** True for a parseable postgres:/postgresql: URL with a hostname. Never throws. */
export function isPostgresUrl(value) {
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    return false
  }
  return (parsed.protocol === 'postgres:' || parsed.protocol === 'postgresql:') && parsed.hostname !== ''
}

/** Exact secret values from the environment to strip from any printed error. */
export function secretValues(env) {
  const values = [env.DATABASE_URL, env.GOOGLE_OAUTH_CLIENT_SECRET, env.GOOGLE_OAUTH_REFRESH_TOKEN]
  try {
    const { password } = new URL(env.DATABASE_URL)
    if (password) values.push(password, decodeURIComponent(password))
  } catch {}
  return values.filter((v) => typeof v === 'string' && v !== '')
}

/** Returns { ok: true } or { ok: false, reason }. Never includes DATABASE_URL in the reason. */
export function checkAuditEnvironment(env) {
  const store = env.PUBLISHER_STORE
  if (store === 'json') {
    return { ok: false, reason: 'PUBLISHER_STORE=json selects the local JSON store. This audit only runs against Neon.' }
  }
  if (store !== 'neon') {
    return {
      ok: false,
      reason: 'PUBLISHER_STORE must be set to exactly "neon". It is unset or has another value, so the store is ambiguous ' +
        '(VERCEL alone is not accepted).',
    }
  }
  const url = typeof env.DATABASE_URL === 'string' ? env.DATABASE_URL.trim() : ''
  if (!url) {
    return { ok: false, reason: 'DATABASE_URL is not set.' }
  }
  if (!isPostgresUrl(url)) {
    return { ok: false, reason: 'DATABASE_URL is not a valid PostgreSQL connection URL (needs the postgres or postgresql scheme and a host).' }
  }
  if (env.AUDIT_CONFIRM !== 'yes') {
    return { ok: false, reason: 'AUDIT_CONFIRM=yes is not set. This reads production job records and needs explicit approval.' }
  }
  return { ok: true }
}

/** The audit itself: store.list() and docs.getDocument() only. */
export async function runAudit({ store, docs, log = console.log, secrets = [] }) {
  const jobs = await store.list()
  const withDoc = jobs.filter((j) => j.documentId && j.status !== 'deleted')

  log(`\nChecking ${withDoc.length} job(s) with a linked Google Doc (of ${jobs.length} total, read-only)...\n`)

  // Job metadata is user-entered text, so it is sanitized exactly like error messages.
  const display = (job) => ({
    id: safeMessage(job.id, secrets),
    title: safeMessage(job.title || '(untitled)', secrets),
    status: safeMessage(job.status, secrets),
  })

  const results = []
  for (const job of withDoc) {
    try {
      await docs.getDocument(job.documentId)
      results.push({ ...display(job), accessible: true })
    } catch (err) {
      results.push({ ...display(job), accessible: false, reason: safeMessage(err.code || err.message, secrets) })
    }
  }

  for (const r of results) {
    log(`${r.accessible ? 'OK  ' : 'FAIL'} ${r.id}  [${r.status}]  ${r.title}${r.accessible ? '' : `  — ${r.reason}`}`)
  }

  const inaccessible = results.filter((r) => !r.accessible)
  log(`\n${results.length - inaccessible.length}/${results.length} accessible.`)
  if (inaccessible.length) {
    log(
      `\n${inaccessible.length} Doc(s) are not accessible to the OAuth-connected Google account. These were likely\n` +
        'shared only with the old service account — re-share them with the new account (or its owner) before\n' +
        'relying on Re-update/Delete for these jobs.\n',
    )
  }
  return results
}

async function main() {
  loadEnv()
  const check = checkAuditEnvironment(process.env)
  if (!check.ok) {
    console.error(`\nRefusing to run the document access audit: ${check.reason}\n`)
    process.exit(1)
  }
  console.log('Store: Neon (PUBLISHER_STORE=neon). DATABASE_URL is set (not shown). Read-only audit.')
  console.log('Output lists internal job ids, titles and statuses. Keep it internal.')

  const secrets = secretValues(process.env)
  const config = getConfig()
  try {
    await runAudit({ store: createStore(config, process.env), docs: createDocsClient(config.google), secrets })
  } catch (err) {
    console.error(`\nAudit failed: ${safeMessage(err.message, secrets)}\n`)
    process.exit(1)
  }
}

if (process.argv[1] && process.argv[1] === fileURLToPath(import.meta.url)) {
  main()
}
