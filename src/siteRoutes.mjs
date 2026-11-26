/**
 * Real site route index, built from the Next.js app's own sitemap files
 * (public/sitemap.xml + one per region: public/<region>/sitemap.xml) — not a guess, not
 * hardcoded. A region without its own sitemap file yet is simply skipped (see loadSiteRoutes).
 * Used to validate CTA / internal-link destinations against pages that
 * actually exist, the same way the writer's audience would experience a
 * broken link.
 *
 * Optional by design: nothing in the existing pipeline requires this. When
 * `deps.siteRoutes` is not provided, destination-existence checks are simply
 * skipped (today's behaviour, unchanged) — see convert/portableText.mjs.
 */
import fs from 'node:fs'
import path from 'node:path'
import { TOOL_ROOT } from './config.mjs'

// tools/blog-publisher/ → repo root is two levels up.
const REPO_ROOT = path.resolve(TOOL_ROOT, '..', '..')

function extractPaths(xml, origin) {
  const paths = new Set()
  const re = /<loc>\s*([^<\s]+)\s*<\/loc>/g
  let m
  while ((m = re.exec(xml))) {
    try {
      const u = new URL(m[1])
      paths.add(u.pathname.endsWith('/') ? u.pathname : `${u.pathname}/`)
    } catch {
      // ignore malformed <loc>
    }
  }
  return paths
}

/**
 * Reads the two sitemap files and returns a Set of absolute pathnames
 * (always trailing-slash, matching this site's routing convention).
 * Returns null (not an empty Set) if neither file is readable, so callers
 * can distinguish "no data available" from "really zero routes".
 */
export function loadSiteRoutes({ repoRoot = REPO_ROOT } = {}) {
  const files = ['', 'us', 'hvac', 'nemt', 'home-services'].map((region) => path.join(repoRoot, 'public', region, 'sitemap.xml'))
  const paths = new Set()
  let found = false
  for (const file of files) {
    if (!fs.existsSync(file)) continue
    found = true
    for (const p of extractPaths(fs.readFileSync(file, 'utf8'))) paths.add(p)
  }
  return found ? paths : null
}

/**
 * Same Set, built from the live website's sitemaps (SITE_ORIGIN/sitemap.xml + /us/sitemap.xml)
 * instead of this repo's files. Used on a hosted deployment, where the repo copy is only as fresh
 * as the last deploy. Cached for `ttlMs`; concurrent callers share one fetch. On failure the last
 * good Set is kept; with none yet, null (= destination check skipped, the existing fallback).
 * Returns a function: get() → Promise<Set|null>.
 */
export function createLiveSiteRoutes({ siteOrigin, fetchImpl = fetch, ttlMs = 10 * 60 * 1000, timeoutMs = 15000, logger } = {}) {
  let cache = null
  let fetchedAt = 0
  let inflight = null
  const refresh = async () => {
    const paths = new Set()
    let found = false
    for (const p of ['/sitemap.xml', '/us/sitemap.xml', '/hvac/sitemap.xml', '/nemt/sitemap.xml', '/home-services/sitemap.xml']) {
      try {
        const res = await fetchImpl(`${siteOrigin}${p}`, { headers: { 'user-agent': 'rytsense-blog-publisher/1.0' }, signal: AbortSignal.timeout(timeoutMs) })
        if (!res.ok) continue
        found = true
        for (const x of extractPaths(await res.text())) paths.add(x)
      } catch (err) {
        logger?.warn('live sitemap fetch failed', { url: `${siteOrigin}${p}`, error: String(err?.message || err) })
      }
    }
    if (found && paths.size) {
      cache = paths
      fetchedAt = Date.now()
    }
    return cache
  }
  return function get() {
    if (cache && Date.now() - fetchedAt < ttlMs) return Promise.resolve(cache)
    if (!inflight) inflight = refresh().finally(() => { inflight = null })
    return inflight
  }
}

/** Normalizes a pathname the same way loadSiteRoutes does, for lookups. */
export function normalizeRoutePath(pathname) {
  const p = String(pathname || '')
  return p.endsWith('/') ? p : `${p}/`
}
