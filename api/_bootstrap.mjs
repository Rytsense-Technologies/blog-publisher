/**
 * Shared bootstrap for the two Vercel functions (api/index.mjs, api/inngest.mjs) — building the
 * same config/docs/sanity/store/pipeline wiring server.mjs builds for local/Render, minus the
 * parts that only make sense for a long-running process (binding a port, the <dataDir>/import/
 * history merge, the "mark interrupted jobs failed on restart" sweep). Prefixed with `_` so
 * Vercel does not turn this file into its own API route.
 */
import { loadDocFormat, getConfig, productionProblems } from '../src/config.mjs'
import { createLogger } from '../src/util/log.mjs'
import { createDocsClient } from '../src/google/docsClient.mjs'
import { createSanityGateway } from '../src/sanity/sanityGateway.mjs'
import { safeFetchImage } from '../src/images/safeFetch.mjs'
import { createStore } from '../src/jobs/storeFactory.mjs'
import { createPipeline } from '../src/jobs/pipeline.mjs'
import { createSanityImport } from '../src/jobs/sanityImport.mjs'
import { loadSiteRoutes, createLiveSiteRoutes } from '../src/siteRoutes.mjs'

export function bootstrap() {
  // Vercel functions use dashboard-configured environment variables only — never a local .env
  // file. (A bundled .env would otherwise leak development-only values like PUBLISHER_HOST.)
  const config = getConfig()
  // Fail loudly and immediately on a cold start rather than misbehaving confusingly later —
  // every invocation of this function logs the same clear reason until it's fixed.
  const problems = productionProblems(config)
  if (problems.length) {
    throw new Error(`Blog publisher misconfigured:\n${problems.map((p) => `- ${p}`).join('\n')}`)
  }
  const format = loadDocFormat()
  format.siteOrigin = config.siteOrigin
  const logger = createLogger(config.dataDir) // VERCEL=1 makes this stdout/stderr-only — see log.mjs

  const docs = createDocsClient(config.google)
  // Created lazily so the dashboard/functions still start (and list what's missing) without a token.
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
  const liveRoutes = config.siteRoutes === 'live' ? createLiveSiteRoutes({ siteOrigin: config.siteOrigin, fetchImpl: fetch, logger }) : null
  const pipeline = createPipeline({
    docs, sanity, fetchImage, format, config, store, logger, siteOrigin: config.siteOrigin, fetchImpl: fetch,
    get siteRoutes() {
      if (config.siteRoutes === 'off') return null
      return liveRoutes ? liveRoutes() : loadSiteRoutes()
    },
  })
  const sanityImport = createSanityImport({ store, sanity, docs, format, config, logger })

  return { config, format, logger, docs, sanity, fetchImage, store, pipeline, sanityImport }
}
