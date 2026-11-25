/**
 * Duplicate protection for pages that exist on the website but not in Sanity
 * (legacy blog pages): one request at import time, before anything is published.
 * The publisher never deploys the website and never waits for it.
 *
 * Returns true only when the URL answers HTTP 200. A network problem returns
 * false (the Sanity duplicate checks still apply).
 */
export async function checkExistingPage(url, { fetchImpl = fetch } = {}) {
  try {
    const res = await fetchImpl(url, { method: 'GET', redirect: 'manual', headers: { 'user-agent': 'rytsense-blog-publisher/1.0' } })
    return res.status === 200
  } catch {
    return false
  }
}
