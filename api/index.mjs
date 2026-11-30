/**
 * Vercel serverless entrypoint for the dashboard + the full /api/* surface. See vercel.json for
 * the rewrites that route /api/session, /api/login, /api/logout, /api/blog/*, /healthz and
 * /format here (everything else under /, /app.js, /styles.css is served by Vercel directly from
 * public/ as static files — never through this function).
 *
 * Reuses createApp() exactly as-is: its handler already has the plain Node (req, res) signature
 * Vercel's Node.js runtime calls, so no separate HTTP layer is written here.
 *
 * Built once per cold start (bootstrap() in api/_bootstrap.mjs); reused across warm invocations
 * of the same instance.
 */
import { bootstrap } from './_bootstrap.mjs'
import { createAuth } from '../src/server/auth.mjs'
import { createApp } from '../src/server/app.mjs'
import { createLimiterFactory } from '../src/server/rateLimitFactory.mjs'
import { inngest } from '../src/inngest/client.mjs'

const { config, logger, docs, store, pipeline, sanityImport } = bootstrap()
const auth = createAuth(config)
const createLimiter = createLimiterFactory()

export default createApp({ config, auth, pipeline, store, docs, logger, inngest, createLimiter, sanityImport })
