/**
 * HTTP layer: dashboard files + JSON API. No framework; node:http only.
 *
 * Security: every /api/blog route needs a signed session; POSTs need the custom
 * `x-publisher-request` header (cannot be sent cross-site without CORS, which is
 * never enabled) and a same-origin Origin; bodies are capped at 64 KB; responses
 * carry a strict CSP. Errors returned to the browser are PublisherError messages
 * only — never stack traces or secrets.
 */
import fs from 'node:fs'
import path from 'node:path'
import { TOOL_ROOT, missingSettings } from '../config.mjs'
import { createRateLimiter } from './rateLimit.mjs'
import { extractDocumentId } from '../google/docUrl.mjs'
import { PublisherError, redact, withRetries } from '../util/misc.mjs'
import { useInngest } from '../inngest/dispatch.mjs'
import { useNeonStore } from '../jobs/storeFactory.mjs'

const PUBLIC_DIR = path.join(TOOL_ROOT, 'public')
const STATIC = { '/': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'], '/styles.css': ['styles.css', 'text/css; charset=utf-8'], '/format': ['../DOC-FORMAT.md', 'text/plain; charset=utf-8'] }
// Exported so a test can confirm vercel.json's static-asset `headers` block (for /, /app.js,
// /styles.css — served by Vercel's CDN directly, bypassing this file entirely) stays in sync
// with these, instead of the two drifting apart silently.
export const SECURITY_HEADERS = {
  'content-security-policy': "default-src 'self'; img-src 'self' https: data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'cache-control': 'no-store',
}
export const HSTS_VALUE = 'max-age=31536000'

function send(res, status, body, headers = {}) {
  const isJson = typeof body !== 'string' && !Buffer.isBuffer(body)
  res.writeHead(status, { ...SECURITY_HEADERS, ...(isJson ? { 'content-type': 'application/json; charset=utf-8' } : {}), ...headers })
  res.end(isJson ? JSON.stringify(body) : body)
}

function readJson(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    if (!/^application\/json/i.test(req.headers['content-type'] || '')) return reject(new PublisherError('Expected JSON.', { status: 415 }))
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > limit) {
        reject(new PublisherError('Request too large.', { status: 413 }))
        req.destroy()
      } else chunks.push(c)
    })
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {})
      } catch {
        reject(new PublisherError('Invalid JSON.', { status: 400 }))
      }
    })
    req.on('error', reject)
  })
}

/**
 * Client address for rate limiting. Behind a hosting proxy (trustProxy) the socket address is the
 * proxy's, so the first X-Forwarded-For entry is used. That header can be forged by a client, which
 * is why login is also limited per account name (see /api/login).
 */
export function clientIp(req, trustProxy) {
  if (trustProxy) {
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()
    if (forwarded) return forwarded
  }
  return req.socket.remoteAddress || 'unknown'
}

/**
 * Health check. The HTTP response never carries any detail beyond the status word — no
 * connection string, no database error text, no stack. A Neon failure is still logged
 * server-side (redacted) so an operator watching logs has something to go on; nothing is logged
 * for the JSON-store path (unchanged — it never was before).
 *  - JSON file store (local/Render, unchanged): 503 if the history directory isn't writable.
 *  - Neon store (Vercel): a writable local disk means nothing there, so instead this runs a
 *    bounded SELECT 1 through the store's own connection (store.ping()) and is 503 if that
 *    fails or times out.
 */
async function health(config, store, logger) {
  if (useNeonStore()) {
    try {
      await store.ping()
      return [200, { status: 'ok' }]
    } catch (err) {
      logger?.error('neon health check failed', { error: redact(err?.message || String(err)) })
      return [503, { status: 'database-unavailable' }]
    }
  }
  try {
    if (config.dataDir) fs.accessSync(config.dataDir, fs.constants.W_OK)
    return [200, { status: 'ok' }]
  } catch {
    return [503, { status: 'storage-unavailable' }]
  }
}

/** History row: what the dashboard table needs. */
export function summarize(job) {
  return {
    id: job.id,
    title: job.title || job.documentTitle || '(not imported)',
    docUrl: job.docUrl,
    sanityDocumentId: job.sanityDocumentId || null,
    slug: job.slug || null,
    region: job.region || null,
    status: job.status,
    createdAt: job.createdAt,
    publishedAt: job.publishedAt || null,
    // URL the post will have on the website (generated from region + slug; the publisher does not deploy).
    blogUrl: job.blogUrl || null,
    createdBy: job.createdBy || null,
    error: job.lastError?.message || (job.status === 'invalid' ? job.errors?.[0] : null) || null,
    canRetryPublish: job.status === 'failed' && job.lastError?.recoverable !== false,
    // Re-update needs both the Google Doc source and the Sanity document it maps to.
    canReupdate: Boolean(job.sanityDocumentId && job.documentId) && job.status !== 'deleted',
    // Delete works for every entry except one that is mid-import/publish: entries with a
    // Sanity document delete it (identity-checked); the rest only lose their history record.
    canDelete: !['publishing', 'importing'].includes(job.status),
    deleteKind: job.sanityDocumentId ? 'sanity' : 'history',
    hasPendingUpdate: Boolean(job.pendingUpdate),
    lastUpdatedAt: job.lastUpdatedAt || null,
    lastUpdatedBy: job.lastUpdatedBy || null,
    updateHistory: job.updateHistory || [],
    deletedAt: job.deletedAt || null,
    deletedBy: job.deletedBy || null,
    importedFromSanity: Boolean(job.importedFromSanity),
    // Sanity block types the importer had no Doc grammar for (see fromPortableText.mjs) —
    // never silently dropped: their text was still written into the Doc as a flagged paragraph,
    // this just lets the dashboard call attention to it.
    unsupportedContent: job.unsupportedContent || null,
  }
}

export function createApp({ config, auth, pipeline, store, docs, logger, inngest, createLimiter = createRateLimiter, sanityImport }) {
  const limits = {
    login: createLimiter({ limit: 10, windowMs: 15 * 60000 }),
    // Per account name, independent of the (forgeable) forwarded address.
    loginName: createLimiter({ limit: 20, windowMs: 15 * 60000 }),
    read: createLimiter({ limit: 300, windowMs: 60000 }),
    import: createLimiter({ limit: 30, windowMs: 10 * 60000 }),
    publish: createLimiter({ limit: 10, windowMs: 10 * 60000 }),
  }
  const limit = async (bucket, key) => {
    if (!(await limits[bucket].allow(`${bucket}:${key}`))) throw new PublisherError('Too many requests. Wait a few minutes and try again.', { code: 'RATE_LIMITED', status: 429 })
  }

  return async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost')
    const ip = clientIp(req, config.trustProxy)
    // Served over HTTPS (secure cookies on): tell browsers to keep using HTTPS.
    if (config.secureCookies) res.setHeader('strict-transport-security', HSTS_VALUE)
    try {
      if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/healthz') {
        const [status, body] = await health(config, store, logger)
        return send(res, status, body)
      }
      if (req.method === 'GET' && STATIC[url.pathname]) {
        const [file, type] = STATIC[url.pathname]
        return send(res, 200, fs.readFileSync(path.join(PUBLIC_DIR, file)), { 'content-type': type })
      }
      if (!url.pathname.startsWith('/api/')) return send(res, 404, { error: 'Not found' })

      if (req.method === 'POST') {
        if (req.headers['x-publisher-request'] !== '1') throw new PublisherError('Missing request header.', { status: 403 })
        const origin = req.headers.origin
        if (origin) {
          // The host the browser used: Host, or (behind a trusted proxy that rewrites Host) X-Forwarded-Host.
          const hosts = [req.headers.host, config.trustProxy ? req.headers['x-forwarded-host'] : null].filter(Boolean)
          let originHost = null
          try {
            originHost = new URL(origin).host
          } catch {
            // "null" or malformed Origin → refused below
          }
          if (!originHost || !hosts.includes(originHost)) throw new PublisherError('Cross-site request refused.', { status: 403 })
        }
      }

      // ── Session
      if (url.pathname === '/api/session' && req.method === 'GET') {
        const sessionUser = auth.userFromRequest(req)
        return send(res, 200, {
          user: sessionUser,
          authConfigured: auth.enabled,
          // Which server settings are unset is only shown to a signed-in user — not to anyone who
          // can reach the sign-in page. (If sign-in itself isn't configured, authConfigured says so
          // and /api/login names the settings.)
          missingSettings: sessionUser ? missingSettings(config) : [],
          siteOrigin: config.siteOrigin,
        })
      }
      if (url.pathname === '/api/login' && req.method === 'POST') {
        await limit('login', ip)
        const body = await readJson(req)
        await limit('loginName', String(body.name || '').trim().toLowerCase().slice(0, 100))
        if (!auth.enabled) throw new PublisherError('Sign-in is not configured. Set PUBLISHER_ACCOUNTS and PUBLISHER_SESSION_SECRET.', { status: 503 })
        const user = auth.login(body.name, body.password)
        if (!user) {
          logger.warn('login failed', { ip })
          throw new PublisherError('Wrong name or password.', { status: 401 })
        }
        logger.info('login', { user, ip })
        return send(res, 200, { user }, { 'set-cookie': auth.sessionCookie(user) })
      }
      if (url.pathname === '/api/logout' && req.method === 'POST') {
        return send(res, 200, { ok: true }, { 'set-cookie': auth.clearCookie() })
      }

      // ── Everything below requires a signed-in user
      const user = auth.userFromRequest(req)
      if (!user) throw new PublisherError('Please sign in.', { code: 'UNAUTHENTICATED', status: 401 })

      if (req.method === 'GET') await limit('read', user)

      if (url.pathname === '/api/blog/validate-url' && req.method === 'POST') {
        await limit('import', user)
        const { url: docUrl } = await readJson(req)
        const documentId = extractDocumentId(docUrl)
        const doc = await docs.getDocument(documentId)
        return send(res, 200, { ok: true, documentId, title: doc.title || '' })
      }
      if (url.pathname === '/api/blog/import' && req.method === 'POST') {
        await limit('import', user)
        const { url: docUrl } = await readJson(req)
        if (useInngest()) {
          // Record the job synchronously (so the dashboard has an id to poll right away), then
          // run fetch/extract/validate durably in the background — a Vercel function can't keep
          // running once this response is sent, so that work can't happen inline here.
          const job = await pipeline.createImportJob(docUrl, user)
          try {
            await inngest.send({ name: 'blog/import.requested', data: { jobId: job.id, user } })
          } catch (err) {
            // The job row already exists (status "importing") but nothing will ever analyze it —
            // mark it failed (recoverable, so it can be deleted/retried from the dashboard) rather
            // than leaving it stuck. Never create a second job as part of this recovery.
            const safeMessage = redact(err.message)
            logger.error('inngest dispatch failed for import', { job: job.id, user, error: safeMessage })
            const lastError = { message: safeMessage || 'Could not schedule the import job.', code: 'DISPATCH_FAILED', recoverable: true, stage: 'dispatch' }
            try {
              await withRetries(() => store.update(job.id, { status: 'failed', lastError }))
            } catch (recoveryErr) {
              // The recovery write itself failed too — never report this as handled. Log safely
              // (no credentials, doc content or keys — just the redacted error text) and still
              // return an error to the caller below; the job is left as "importing" for now.
              logger.error('import recovery update failed after dispatch failure', {
                job: job.id,
                user,
                dispatchError: safeMessage,
                recoveryError: redact(recoveryErr.message),
              })
            }
            throw new PublisherError('Could not schedule the import. Please try again.', { code: 'DISPATCH_FAILED', status: 503, recoverable: true })
          }
          logger.info('import requested (inngest)', { job: job.id, user })
          return send(res, 202, job)
        }
        const job = await pipeline.importDoc(docUrl, user)
        return send(res, 201, job)
      }
      if (url.pathname === '/api/blog/validate' && req.method === 'POST') {
        await limit('import', user)
        const { id } = await readJson(req)
        return send(res, 200, await pipeline.revalidate(String(id || '')))
      }
      if (url.pathname === '/api/blog/history' && req.method === 'GET') {
        return send(res, 200, { jobs: (await store.list({ limit: 200 })).slice(0, 200).map(summarize) })
      }

      if (url.pathname === '/api/sanity/posts' && req.method === 'GET') {
        if (!sanityImport) throw new PublisherError('Sanity import is not configured.', { status: 503 })
        const region = url.searchParams.get('region') || ''
        const search = url.searchParams.get('search') || ''
        const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0)
        const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 20))
        return send(res, 200, await sanityImport.listPosts({ region, search, offset, limit }))
      }
      if (url.pathname === '/api/sanity/import' && req.method === 'POST') {
        if (!sanityImport) throw new PublisherError('Sanity import is not configured.', { status: 503 })
        await limit('import', user)
        // Type-checked in importFromSanity (a string Sanity post id); never coerced here.
        const { sanityId } = await readJson(req)
        const job = await sanityImport.importFromSanity(sanityId, user)
        return send(res, 200, summarize(job))
      }

      const m = url.pathname.match(/^\/api\/blog\/([0-9a-f-]{36})\/(preview|status|publish|reupdate\/fetch|reupdate\/apply|delete)$/)
      if (m) {
        const [, id, action] = m
        const job = await store.get(id)
        if (!job) throw new PublisherError('Job not found.', { status: 404 })
        if (action === 'preview' && req.method === 'GET') {
          return send(res, 200, {
            ...summarize(job),
            preview: job.preview || null,
            errors: job.errors,
            warnings: job.warnings,
            stages: job.stages,
            pendingUpdate: job.pendingUpdate || null,
          })
        }
        if (action === 'status' && req.method === 'GET') return send(res, 200, { ...summarize(job), stages: job.stages, lastError: job.lastError || null })
        if (action === 'publish' && req.method === 'POST') {
          await limit('publish', user)
          // What the user confirmed in the Publish dialog: which Studio draft revision (if any)
          // may be discarded when this import updates an existing post. Checked again against
          // Sanity right before writing (pipeline.mjs updateExisting) — any other draft is kept.
          const body = await readJson(req)
          await pipeline.recordPublishConfirmation(id, user, { discardDraftRev: body.discardDraftRev ?? null })
          if (useInngest()) {
            // Same validation publish() would do locally, as an early check — the Inngest
            // function re-checks and claims the job atomically before doing anything, which is
            // the actual cross-instance-safe guarantee.
            const problem = pipeline.checkPublishable(job)
            if (problem) throw problem
            try {
              await inngest.send({ name: 'blog/publish.requested', data: { jobId: id, user } })
            } catch (err) {
              // Nothing was claimed yet (the Inngest function does that), so the job is still in
              // its publishable status — the user can simply try again.
              logger.error('inngest dispatch failed for publish', { job: id, user, error: redact(err.message) })
              throw new PublisherError('Could not schedule publishing. Please try again.', { code: 'DISPATCH_FAILED', status: 503, recoverable: true })
            }
            logger.info('publish requested (inngest)', { job: id, user })
            return send(res, 202, summarize(job))
          }
          const { job: started } = pipeline.publish(id, user)
          logger.info('publish requested', { job: id, user })
          return send(res, 202, summarize(started))
        }
        if (action === 'reupdate/fetch' && req.method === 'POST') {
          await limit('import', user)
          const updated = await pipeline.fetchForReupdate(id, user)
          return send(res, 200, { ...summarize(updated), pendingUpdate: updated.pendingUpdate || null })
        }
        if (action === 'reupdate/apply' && req.method === 'POST') {
          await limit('publish', user)
          const updated = await pipeline.applyReupdate(id, user)
          return send(res, 200, { ...summarize(updated), ...(updated.message ? { message: updated.message } : {}) })
        }
        if (action === 'delete' && req.method === 'POST') {
          await limit('publish', user)
          // The request body is ignored: what gets deleted comes from the stored entry only.
          const result = await pipeline.deletePost(id, user)
          logger.info('delete requested', { job: id, user, kind: result.removed ? 'history' : 'sanity' })
          return send(res, 200, result.removed ? { id, removed: true, ...(result.message ? { message: result.message } : {}) } : { ...summarize(result), ...(result.message ? { message: result.message } : {}) })
        }
      }
      return send(res, 404, { error: 'Not found' })
    } catch (err) {
      if (err instanceof PublisherError) return send(res, err.status || 400, { error: err.message, code: err.code })
      logger.error('unhandled', { path: url.pathname, error: redact(err?.stack || err) })
      return send(res, 500, { error: 'Something went wrong. Check the publisher log.' })
    }
  }
}
