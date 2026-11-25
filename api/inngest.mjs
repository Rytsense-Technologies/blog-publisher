/**
 * Vercel serverless entrypoint for Inngest: registers and serves the import/publish functions
 * (src/inngest/functions.mjs) at /api/inngest, where the Inngest platform invokes them over
 * HTTP. Uses the `inngest/node` adapter — a plain Node (req, res) handler, the same signature
 * Vercel's Node.js runtime calls, matching how api/index.mjs reuses createApp() directly.
 *
 * Built with the same store/pipeline/logger wiring (api/_bootstrap.mjs) api/index.mjs uses, so
 * the Inngest functions operate on the exact same Neon-backed store and pipeline the HTTP API does.
 */
import { serve } from 'inngest/node'
import { bootstrap } from './_bootstrap.mjs'
import { inngest } from '../src/inngest/client.mjs'
import { createInngestFunctions } from '../src/inngest/functions.mjs'

const { store, pipeline, logger } = bootstrap()
const functions = createInngestFunctions({ pipeline, store, logger })

export default serve({ client: inngest, functions })
