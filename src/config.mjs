/**
 * Configuration: environment variables (from tools/blog-publisher/.env, never
 * the browser) plus the document-format rules in config/doc-format.json.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { useNeonStore } from './jobs/storeFactory.mjs'

export const TOOL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** Minimal .env parser: KEY=value, optional quotes, `\n` escapes inside double quotes. */
export function parseEnvFile(text) {
  const out = {}
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq < 1) continue
    const key = line.slice(0, eq).trim()
    let value = line.slice(eq + 1).trim()
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1).replace(/\\n/g, '\n')
    } else if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
      value = value.slice(1, -1)
    }
    out[key] = value
  }
  return out
}

/** Loads tools/blog-publisher/.env into process.env without overriding values already set. */
export function loadEnv(file = path.join(TOOL_ROOT, '.env')) {
  if (!fs.existsSync(file)) return
  const parsed = parseEnvFile(fs.readFileSync(file, 'utf8'))
  for (const [k, v] of Object.entries(parsed)) {
    if (process.env[k] === undefined) process.env[k] = v
  }
}

export function loadDocFormat(file = path.join(TOOL_ROOT, 'config', 'doc-format.json')) {
  const format = JSON.parse(fs.readFileSync(file, 'utf8'))
  // CTA library (predefined [CTA:NAME] markers) travels on the same format
  // object — it is read in exactly the places doc-format.json already is.
  format.ctaLibrary = loadCtaLibrary()
  return format
}

export function loadCtaLibrary(file = path.join(TOOL_ROOT, 'config', 'cta-library.json')) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  const { $comment, ...library } = raw
  return library
}

/** Production = a hosted deployment (Render sets RENDER=true, Vercel sets VERCEL=1) or NODE_ENV=production. */
export function isProduction(env = process.env) {
  return env.NODE_ENV === 'production' || env.RENDER === 'true' || env.VERCEL === '1'
}

const flag = (value, fallback) => (value === undefined || value === '' ? fallback : value === 'true')

export function getConfig(env = process.env) {
  const production = isProduction(env)
  return {
    production,
    // Local: loopback only (unchanged). Hosted: all interfaces, so the platform's proxy can reach it.
    host: env.PUBLISHER_HOST || (production ? '0.0.0.0' : '127.0.0.1'),
    // Hosted platforms assign PORT. Locally PUBLISHER_PORT keeps priority so a PORT left over
    // from another tool (e.g. a Next.js dev server) does not move the publisher.
    port: Number((production ? env.PORT || env.PUBLISHER_PORT : env.PUBLISHER_PORT || env.PORT) || 4310),
    dataDir: env.PUBLISHER_DATA_DIR || path.join(TOOL_ROOT, 'data'),
    // In production the history must live on a persistent disk, so the path must be explicit.
    dataDirExplicit: Boolean(env.PUBLISHER_DATA_DIR),
    sessionSecret: env.PUBLISHER_SESSION_SECRET || '',
    accounts: env.PUBLISHER_ACCOUNTS || '',
    // Secure (HTTPS-only) cookies: on by default in production, off by default locally.
    secureCookies: flag(env.PUBLISHER_SECURE_COOKIES, production),
    // Behind a hosting proxy the socket address is the proxy's; use X-Forwarded-For instead.
    trustProxy: flag(env.PUBLISHER_TRUST_PROXY, production),
    // Where internal-link / CTA destination checks get the site's page list:
    //   repo = this repo's public/sitemap.xml files (local default, unchanged)
    //   live = SITE_ORIGIN/sitemap.xml + /us/sitemap.xml, cached (production default: a server's
    //          copy of the repo is only as fresh as its last deploy)
    //   off  = no destination check
    siteRoutes: ['repo', 'live', 'off'].includes(env.PUBLISHER_SITE_ROUTES) ? env.PUBLISHER_SITE_ROUTES : production ? 'live' : 'repo',
    google: {
      // OAuth 2.0 user authentication (not a service account): this account has no Google
      // Workspace, and service accounts cannot create files in a regular My Drive at all. A
      // one-time browser consent (scripts/google-oauth-setup.mjs) produces these three values.
      oauthClientId: env.GOOGLE_OAUTH_CLIENT_ID || '',
      oauthClientSecret: env.GOOGLE_OAUTH_CLIENT_SECRET || '',
      oauthRefreshToken: env.GOOGLE_OAUTH_REFRESH_TOKEN || '',
    },
    sanity: {
      projectId: env.SANITY_PROJECT_ID || 'qpte1dkr',
      dataset: env.SANITY_DATASET || 'production',
      apiVersion: env.SANITY_API_VERSION || '2024-10-01',
      token: env.SANITY_WRITE_TOKEN || env.SANITY_API_WRITE_TOKEN || '',
    },
    // Used to build the blog URL shown after publishing (/blog/<slug>/ or /us/blog/<slug>/).
    siteOrigin: (env.SITE_ORIGIN || 'https://rytsensetech.com').replace(/\/+$/, ''),
    images: {
      maxBytes: Number(env.IMAGE_MAX_BYTES || 10 * 1024 * 1024),
      timeoutMs: Number(env.IMAGE_TIMEOUT_MS || 20000),
    },
  }
}

/** Names of the settings that are missing for each integration (shown on the dashboard, never the values). */
export function missingSettings(config) {
  const missing = []
  if (!config.google.oauthClientId) missing.push('GOOGLE_OAUTH_CLIENT_ID')
  if (!config.google.oauthClientSecret) missing.push('GOOGLE_OAUTH_CLIENT_SECRET')
  if (!config.google.oauthRefreshToken) missing.push('GOOGLE_OAUTH_REFRESH_TOKEN')
  if (!config.sanity.token) missing.push('SANITY_WRITE_TOKEN')
  if (!config.sessionSecret || config.sessionSecret.length < 32) missing.push('PUBLISHER_SESSION_SECRET (32+ chars)')
  if (!config.accounts) missing.push('PUBLISHER_ACCOUNTS')
  return missing
}

/**
 * Settings that make a production start unsafe. The server refuses to start in production while
 * any are present (locally this is never checked, so development behaviour is unchanged).
 * Google/Sanity credentials are not on this list: the dashboard reports those by name.
 */
export function productionProblems(config, env = process.env) {
  if (!config.production) return []
  const problems = []
  // A local disk is only required for the JSON file store (Render). On Vercel the Neon store is
  // the persistent one, and there usually isn't a writable disk to point PUBLISHER_DATA_DIR at.
  if (!useNeonStore(env) && !config.dataDirExplicit) problems.push('PUBLISHER_DATA_DIR is not set. Point it at the persistent disk (e.g. /var/data), otherwise history is lost on every deploy.')
  if (!config.secureCookies) problems.push('PUBLISHER_SECURE_COOKIES=false is not allowed in production (the dashboard is served over HTTPS).')
  if (!config.sessionSecret || config.sessionSecret.length < 32) problems.push('PUBLISHER_SESSION_SECRET must be 32+ characters.')
  if (!config.accounts) problems.push('PUBLISHER_ACCOUNTS is empty: nobody could sign in.')
  if (['127.0.0.1', 'localhost', '::1'].includes(config.host)) problems.push(`PUBLISHER_HOST=${config.host} is unreachable from the hosting proxy. Remove it (production binds 0.0.0.0).`)
  if (env.VERCEL === '1') {
    if (!env.DATABASE_URL) problems.push('DATABASE_URL is not set. Required on Vercel: this is the Neon job store, the only persistent history there is.')
    if (!env.INNGEST_EVENT_KEY) problems.push('INNGEST_EVENT_KEY is not set. Required on Vercel to dispatch durable import/publish jobs.')
    if (!env.INNGEST_SIGNING_KEY) problems.push('INNGEST_SIGNING_KEY is not set. Required on Vercel so /api/inngest only accepts requests actually signed by Inngest.')
  }
  return problems
}
