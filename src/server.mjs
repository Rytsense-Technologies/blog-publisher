#!/usr/bin/env node
/**
 * Rytsense blog publisher — entry point.
 *   Local:   npm run publisher            → http://127.0.0.1:4310 (unchanged)
 *   Hosted:  node src/server.mjs          → 0.0.0.0:$PORT  (see DEPLOY-RENDER.md)
 * Separate from the Next.js site: nothing here is part of `next build` or `out/`.
 */
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { loadEnv, loadDocFormat, getConfig, missingSettings, productionProblems } from './config.mjs'
import { createLogger } from './util/log.mjs'
import { createDocsClient } from './google/docsClient.mjs'
import { createSanityGateway } from './sanity/sanityGateway.mjs'
import { safeFetchImage } from './images/safeFetch.mjs'
import { createStore } from './jobs/storeFactory.mjs'
import { inngest } from './inngest/client.mjs'
import { importPendingHistory } from './jobs/importHistory.mjs'
import { createPipeline } from './jobs/pipeline.mjs'
import { createSanityImport } from './jobs/sanityImport.mjs'
import { createAuth } from './server/auth.mjs'
import { createApp } from './server/app.mjs'
import { loadSiteRoutes, createLiveSiteRoutes } from './siteRoutes.mjs'

// Local .env (gitignored). On a host there is no .env file: settings come from the
// environment, and values already in the environment always win.
loadEnv()
const config = getConfig()
// testing
// Production safety: refuse to start with settings that would lose history or weaken sign-in.
const problems = productionProblems(config)
if (problems.length) {
  console.error(`\n  Blog publisher NOT started (production settings):\n${problems.map((p) => `   - ${p}`).join('\n')}\n  See tools/blog-publisher/DEPLOY-RENDER.md\n`)
  process.exit(1)
}
// The history directory must be writable before anything is accepted.
try {
  fs.mkdirSync(config.dataDir, { recursive: true })
  const probe = path.join(config.dataDir, `.write-test-${process.pid}`)
  fs.writeFileSync(probe, 'ok')
  fs.unlinkSync(probe)
} catch (err) {
  console.error(`\n  Blog publisher NOT started: history directory ${config.dataDir} is not writable (${err.code || err.message}).\n`)
  process.exit(1)
}

const format = loadDocFormat()
format.siteOrigin = config.siteOrigin
const logger = createLogger(config.dataDir)

const docs = createDocsClient(config.google)
// Created lazily so the dashboard still starts (and lists what is missing) without a token.
let gateway = null
const sanity = new Proxy(
  {},
  {
    get: (_, prop) => (...args) => {
      if (!gateway) gateway = createSanityGateway(config.sanity)
      return gateway[prop](...args)
    },
  },
)

const fetchImage = (url) => safeFetchImage(url, config.images)
const store = createStore(config)

// One-time migration: history files dropped into <dataDir>/import/ are merged (never overwriting).
await importPendingHistory(store, config.dataDir, logger)

const liveRoutes = config.siteRoutes === 'live' ? createLiveSiteRoutes({ siteOrigin: config.siteOrigin, fetchImpl: fetch, logger }) : null
const pipeline = createPipeline({
  docs, sanity, fetchImage, format, config, store, logger, siteOrigin: config.siteOrigin, fetchImpl: fetch,
  // Site page list for internal-link / CTA destination checks (PUBLISHER_SITE_ROUTES):
  //   repo (local default): this repo's public/sitemap.xml + public/us/sitemap.xml, re-read on every
  //     import so a freshly-added page is picked up without a restart; null when the files are absent.
  //   live (hosted default): the live site's sitemaps, cached 10 minutes.
  //   off: no check.
  // null always means "destination check skipped", the behaviour before this feature existed.
  get siteRoutes() {
    if (config.siteRoutes === 'off') return null
    return liveRoutes ? liveRoutes() : loadSiteRoutes()
  },
})
const sanityImport = createSanityImport({ store, sanity, docs, format, config, logger })
const auth = createAuth(config)

// Jobs interrupted by a restart or deploy: anything still running is marked failed. Retry is safe:
// a job that already created its document only re-confirms it in Sanity.
for (const job of await store.list()) {
  if (job.status === 'publishing' || job.status === 'importing') {
    await store.update(job.id, {
      status: 'failed',
      lastError: { message: 'The publisher restarted while this job was running. Retry is safe.', code: 'RESTARTED', recoverable: true, stage: 'unknown' },
    })
  }
}

const server = http.createServer(createApp({ config, auth, pipeline, store, docs, logger, inngest, sanityImport }))
server.headersTimeout = 30000
server.listen(config.port, config.host, () => {
  console.log(`\n  Rytsense blog publisher → http://${config.host}:${config.port}${config.production ? ' (production)' : ''}\n`)
  const missing = missingSettings(config)
  if (missing.length) console.log(`  Not configured yet: ${missing.join(', ')}\n  See tools/blog-publisher/README.md\n`)
  if (config.host !== '127.0.0.1' && config.host !== 'localhost' && !config.secureCookies) {
    console.log('  WARNING: listening beyond localhost without PUBLISHER_SECURE_COOKIES=true. Put it behind HTTPS.\n')
  }
})

// Graceful stop (hosts send SIGTERM before a deploy/restart): stop accepting requests and let the
// last history write finish. A job still running is marked failed (and retryable) on the next start.
let stopping = false
function shutdown(signal) {
  if (stopping) return
  stopping = true
  logger.info('shutting down', { signal })
  server.close()
  setTimeout(() => process.exit(0), 10000).unref()
  store.flush().finally(() => process.exit(0))
}
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
