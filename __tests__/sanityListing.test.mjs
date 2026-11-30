// sanityGateway.listPosts + the small reverse lookups used to regenerate a Doc from a Sanity
// post (src/convert/fromPortableText.mjs). Fake Sanity client only (no mockSanity() facade,
// same pattern as template.test.mjs's "Sanity gateway patch" tests) — these test the gateway's
// own query-building and result-shaping, not the higher-level pipeline facade.
import { describe, it, expect } from 'vitest'
import { createSanityGateway } from '../src/sanity/sanityGateway.mjs'

const POSTS = [
  { _id: 'post-global-a', title: 'Alpha', region: 'global', slug: 'a', publishedAt: '2026-01-03', _updatedAt: '2026-01-03' },
  { _id: 'post-us-b', title: 'Beta', region: 'us', slug: 'b', publishedAt: '2026-01-02', _updatedAt: '2026-01-02' },
  { _id: 'post-global-c', title: 'Gamma', region: 'global', slug: 'c', publishedAt: '2026-01-01', _updatedAt: '2026-01-01' },
]

/** Fakes just enough of @sanity/client's fetch() to exercise listPosts' own filtering/paging logic. */
function fakeListClient(posts) {
  const calls = []
  return {
    calls,
    async fetch(query, params) {
      calls.push({ query, params })
      let items = posts
      if (params.region) items = items.filter((p) => p.region === params.region)
      if (params.search) items = items.filter((p) => p.title.toLowerCase().startsWith(params.search.toLowerCase()))
      if (query.startsWith('count(')) return items.length
      return items.slice(params.offset, params.end)
    },
  }
}

describe('sanityGateway.listPosts', () => {
  it('returns items + total with no filters, newest first', async () => {
    const gw = createSanityGateway({}, { client: fakeListClient(POSTS) })
    const { items, total } = await gw.listPosts({ offset: 0, limit: 20 })
    expect(total).toBe(3)
    expect(items.map((i) => i._id)).toEqual(['post-global-a', 'post-us-b', 'post-global-c'])
  })

  it('filters by region', async () => {
    const gw = createSanityGateway({}, { client: fakeListClient(POSTS) })
    const { items, total } = await gw.listPosts({ region: 'us', offset: 0, limit: 20 })
    expect(total).toBe(1)
    expect(items.map((i) => i._id)).toEqual(['post-us-b'])
  })

  it('filters by a title search', async () => {
    const gw = createSanityGateway({}, { client: fakeListClient(POSTS) })
    const { items, total } = await gw.listPosts({ search: 'gam', offset: 0, limit: 20 })
    expect(total).toBe(1)
    expect(items[0]._id).toBe('post-global-c')
  })

  it('paginates with offset/limit while total reflects the whole filtered set', async () => {
    const gw = createSanityGateway({}, { client: fakeListClient(POSTS) })
    const page1 = await gw.listPosts({ offset: 0, limit: 2 })
    expect(page1.items.map((i) => i._id)).toEqual(['post-global-a', 'post-us-b'])
    expect(page1.total).toBe(3)
    const page2 = await gw.listPosts({ offset: 2, limit: 2 })
    expect(page2.items.map((i) => i._id)).toEqual(['post-global-c'])
  })
})

describe('sanityGateway reverse lookups (for regenerating a Doc from a Sanity post)', () => {
  it('getAuthorName / getCategoryName return the resolved name, null for no id', async () => {
    const gw = createSanityGateway({}, { client: { fetch: async () => 'Ramkumar Pichandi' } })
    expect(await gw.getAuthorName('author-1')).toBe('Ramkumar Pichandi')
    expect(await gw.getAuthorName(null)).toBeNull()
    const gw2 = createSanityGateway({}, { client: { fetch: async () => 'RCM' } })
    expect(await gw2.getCategoryName('cat-1')).toBe('RCM')
    expect(await gw2.getCategoryName(undefined)).toBeNull()
  })

  it('getTagNames resolves a list, empty input never calls the client', async () => {
    let called = false
    const gw = createSanityGateway({}, { client: { fetch: async () => { called = true; return ['RCM', 'Denials'] } } })
    expect(await gw.getTagNames(['t1', 't2'])).toEqual(['RCM', 'Denials'])
    expect(called).toBe(true)
    called = false
    expect(await gw.getTagNames([])).toEqual([])
    expect(called).toBe(false)
  })

  it('getPostRef resolves region+slug for an internal-link target', async () => {
    const gw = createSanityGateway({}, { client: { fetch: async () => ({ region: 'us', slug: 'x' }) } })
    expect(await gw.getPostRef('post-us-x')).toEqual({ region: 'us', slug: 'x' })
    expect(await gw.getPostRef(null)).toBeNull()
  })

  it('getAssetUrl resolves an asset reference to its CDN URL', async () => {
    const gw = createSanityGateway({}, { client: { fetch: async () => 'https://cdn.sanity.io/images/p/d/abc-1200x630.png' } })
    expect(await gw.getAssetUrl('image-abc')).toBe('https://cdn.sanity.io/images/p/d/abc-1200x630.png')
    expect(await gw.getAssetUrl(null)).toBeNull()
  })
})
