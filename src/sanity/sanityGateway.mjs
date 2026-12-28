/**
 * All Sanity reads/writes for the publisher, using the official @sanity/client
 * with the server-side write token.
 *
 * Publishing convention of this project: published documents have plain IDs
 * (`post-global-<slug>`, `post-us-<slug>` — same as the migration scripts) and
 * drafts live under `drafts.<id>`. Creating the plain ID publishes the post;
 * `create()` fails with 409 if that ID already exists, so createPost can never
 * overwrite a post. Updating an existing post (Re-update, or an import whose
 * URL already exists — see pipeline.mjs resolveExisting) only ever patches the
 * importer-managed fields of one exact, identity-checked document ID.
 */
import { createClient } from '@sanity/client'
import { PublisherError } from '../util/misc.mjs'

const KNOWN_REGIONS = ['us', 'global', 'hvac', 'nemt', 'home-services']

export function postDocumentId(region, slug) {
  const prefix = `post-${KNOWN_REGIONS.includes(region) ? region : 'global'}`
  return `${prefix}-${String(slug).replace(/[^a-zA-Z0-9_-]/g, '-').replace(/-+/g, '-')}`.slice(0, 128)
}

// Never present on a document: unsetting it changes nothing. It only gives a guard patch (one that
// exists to carry `ifRevisionID` ahead of a delete in the same transaction) an operation to run.
export const REVISION_GUARD_FIELD = '_publisherRevisionGuard'

export function createSanityGateway(settings, { client } = {}) {
  if (!client) {
    if (process.env.VITEST) throw new Error('Tests must inject a mocked Sanity client — never the real dataset.')
    if (!settings.token) {
      throw new PublisherError('Sanity write access is not configured. Set SANITY_WRITE_TOKEN in tools/blog-publisher/.env.', {
        code: 'SANITY_NOT_CONFIGURED',
        status: 503,
      })
    }
    client = createClient({
      projectId: settings.projectId,
      dataset: settings.dataset,
      apiVersion: settings.apiVersion,
      token: settings.token,
      useCdn: false,
      perspective: 'raw',
    })
  }

  // A 409 from a revision-guarded transaction: some document changed since it was checked (an
  // `ifRevisionID` mismatch, or a `create` whose ID now exists). Nothing in the transaction applied.
  const revisionGuarded = async (id, fn) => {
    try {
      return await fn()
    } catch (err) {
      const status = err?.statusCode || err?.response?.statusCode
      if (status === 409) {
        throw new PublisherError(`${id} (or its Studio draft) changed in Sanity while publishing. Nothing was written. Click Re-validate to review the latest version, then publish again.`, { code: 'REVISION_CHANGED', status: 409, recoverable: true })
      }
      return wrap('document update', () => Promise.reject(err))
    }
  }

  const wrap = async (what, fn) => {
    try {
      return await fn()
    } catch (err) {
      if (err instanceof PublisherError) throw err
      const status = err?.statusCode || err?.response?.statusCode
      if (status === 401 || status === 403) {
        throw new PublisherError(`Sanity refused ${what} (HTTP ${status}). The SANITY_WRITE_TOKEN needs Editor permission.`, { code: 'SANITY_AUTH', status: 502 })
      }
      throw new PublisherError(`Sanity ${what} failed: ${err?.message || 'unknown error'}`, { code: 'SANITY_ERROR', status: 502, recoverable: true })
    }
  }

  const matchOne = async (kind, query, params, nameForError, listQuery) => {
    const rows = await wrap(`${kind} lookup`, () => client.fetch(query, params))
    if (rows.length === 1) return rows[0]
    const all = await wrap(`${kind} list`, () => client.fetch(listQuery))
    if (!rows.length) {
      throw new PublisherError(`${kind} "${nameForError}" was not found in Sanity. Available: ${all.join(', ') || 'none'}.`, { code: `${kind.toUpperCase()}_NOT_FOUND` })
    }
    throw new PublisherError(`${kind} "${nameForError}" matches more than one ${kind.toLowerCase()} in Sanity. Use the exact name.`, { code: `${kind.toUpperCase()}_AMBIGUOUS` })
  }

  return {
    async findAuthor(name) {
      const n = String(name || '').trim()
      return matchOne(
        'Author',
        `*[_type == "author" && !(_id in path("drafts.**")) && (lower(name) == lower($n) || lower(internalName) == lower($n) || slug.current == $s)]{ _id, name }`,
        { n, s: n.toLowerCase().replace(/\s+/g, '-') },
        n,
        `*[_type == "author" && !(_id in path("drafts.**"))] | order(name asc).name`,
      )
    },

    async findCategory(name) {
      const n = String(name || '').trim()
      return matchOne(
        'Category',
        `*[_type == "category" && !(_id in path("drafts.**")) && (lower(title) == lower($n) || slug.current == $s)]{ _id, title }`,
        { n, s: n.toLowerCase().replace(/\s+/g, '-') },
        n,
        `*[_type == "category" && !(_id in path("drafts.**"))] | order(title asc).title`,
      )
    },

    /** Tag by name, or null if not found (tags are optional — never Sanity-created on the fly). */
    async findTagByName(name) {
      const n = String(name || '').trim()
      const rows = await wrap('Tag lookup', () =>
        client.fetch(`*[_type == "tag" && !(_id in path("drafts.**")) && (lower(title) == lower($n) || slug.current == $s)]{ _id, title }`, {
          n,
          s: n.toLowerCase().replace(/\s+/g, '-'),
        }),
      )
      return rows[0] || null
    },

    /** Published post _id for an internal link, or null. */
    async findPostId(region, slug) {
      return wrap('post lookup', () =>
        client.fetch(`*[_type == "post" && region == $region && slug.current == $slug && !(_id in path("drafts.**"))][0]._id`, { region, slug }),
      )
    },

    /**
     * Any post (published or draft) already using this slug + region, or this document ID.
     * region/slug are projected so the caller can verify each match really is this URL —
     * a document can sit at the predictable ID with a different slug/region (renamed in Studio).
     */
    async findConflicts(region, slug) {
      const id = postDocumentId(region, slug)
      return wrap('duplicate check', () =>
        client.fetch(
          `*[(_type == "post" && region == $region && slug.current == $slug) || _id in [$id, "drafts." + $id]]{ _id, _rev, title, _createdAt, region, "slug": slug.current, publishedAt }`,
          { region, slug, id },
        ),
      )
    },

    /**
     * Published posts for the "Import existing Sanity posts" picker — read-only, paginated,
     * optionally filtered by region and/or a title search. Never includes drafts.
     */
    async listPosts({ region = '', search = '', offset = 0, limit = 20 } = {}) {
      const filter = `_type == "post" && !(_id in path("drafts.**"))` +
        (region ? ` && region == $region` : '') +
        (search ? ` && title match $search + "*"` : '')
      const params = { region, search, offset, end: offset + limit }
      const [items, total] = await Promise.all([
        wrap('post listing', () =>
          client.fetch(
            `*[${filter}] | order(publishedAt desc) [$offset...$end]{ _id, title, region, "slug": slug.current, publishedAt, _updatedAt }`,
            params,
          ),
        ),
        wrap('post count', () => client.fetch(`count(*[${filter}])`, params)),
      ])
      return { items, total }
    },

    /** Reverse lookups used to put real names back into a regenerated Google Doc (see fromPortableText.mjs). */
    async getAuthorName(id) {
      if (!id) return null
      return wrap('author lookup', () => client.fetch(`*[_id == $id][0].name`, { id }))
    },
    async getCategoryName(id) {
      if (!id) return null
      return wrap('category lookup', () => client.fetch(`*[_id == $id][0].title`, { id }))
    },
    async getTagNames(ids) {
      if (!ids?.length) return []
      return wrap('tag lookup', () => client.fetch(`*[_id in $ids].title`, { ids }))
    },
    /** region + slug for a post id — used to turn an internalLink markDef back into a real URL. */
    async getPostRef(id) {
      if (!id) return null
      return wrap('post ref lookup', () => client.fetch(`*[_id == $id][0]{ region, "slug": slug.current }`, { id }))
    },
    /** The CDN URL for an uploaded image asset — used to write an "Image:" line for a regenerated Doc. */
    async getAssetUrl(assetRef) {
      if (!assetRef) return null
      return wrap('asset lookup', () => client.fetch(`*[_id == $id][0].url`, { id: assetRef }))
    },

    async uploadImage(buffer, { filename, contentType }) {
      const asset = await wrap('image upload', () => client.assets.upload('image', buffer, { filename, contentType }))
      return asset._id
    },

    /** Creates the published document. Throws DUPLICATE (not recoverable) if the ID exists. */
    async createPost(doc) {
      try {
        return await client.create(doc)
      } catch (err) {
        const status = err?.statusCode || err?.response?.statusCode
        if (status === 409) {
          throw new PublisherError(`A post with ID ${doc._id} already exists in Sanity. Nothing was overwritten.`, { code: 'DUPLICATE', status: 409 })
        }
        return wrap('document creation', () => Promise.reject(err))
      }
    },

    /** Reads the document back through the published perspective (what the website build sees). */
    async getPublished(id) {
      return wrap('publish check', () =>
        client.fetch(`*[_id == $id && !(_id in path("drafts.**"))][0]{ _id, _createdAt, title, "slug": slug.current, region }`, { id }),
      )
    },

    /** The complete document as stored — used for the Re-update diff/preview and identity checks before delete. Never a narrow projection. */
    async getFullPost(id) {
      return wrap('post fetch', () => client.fetch(`*[_id == $id][0]`, { id }))
    },

    /**
     * Patches an already-published post with freshly re-imported content,
     * touching ONLY the fields buildPostDocument manages (title, excerpt,
     * images, body, category, tags, seo, author, articleType, inlineFaq,
     * publishedAt, word/reading-time counts, templateVariant, sidebarCta).
     * Every other field on the document — relatedPosts, pillarPost,
     * coAuthors, reviewer, reviewedAt, closingCta, contactForm, additional
     * categories, faqReferences, breadcrumbTrail, lastSubstantiveUpdate — is
     * left exactly as it was: this is a `.patch().set()`, never a full
     * replace. `_id`, `_type`, `slug` and `region` are identity and are
     * never part of the patch, even if present on `doc`.
     */
    async updatePost(id, doc, { unset = [], ifRevisionID, discardDraftRev } = {}) {
      const { _id, _type, slug, region, ...patchFields } = doc
      // `unset` is limited to fields the importer manages (currently templateVariant, for
      // a Doc that switches back to "Template: Default"); identity fields are never unset.
      const toUnset = unset.filter((f) => f === 'templateVariant' && !(f in patchFields))
      if (ifRevisionID) {
        // Import-update of an existing post (pipeline.mjs updateExisting). One transaction:
        //  - the patch only applies if the published document is still at the revision that was
        //    checked (`ifRevisionID`) — a newer Studio edit makes Sanity reject everything;
        //  - when the user confirmed discarding the Studio draft at revision `discardDraftRev`,
        //    a guard patch on the draft (same ifRevisionID rule) runs before its delete, so a
        //    draft edited after that confirmation aborts the transaction instead of being lost.
        //    Without a confirmed revision the draft is never touched.
        let tx = client.transaction().patch(id, { set: patchFields, ...(toUnset.length ? { unset: toUnset } : {}), ifRevisionID })
        if (discardDraftRev) tx = tx.patch(`drafts.${id}`, { ifRevisionID: discardDraftRev, unset: [REVISION_GUARD_FIELD] }).delete(`drafts.${id}`)
        return revisionGuarded(id, () => tx.commit())
      }
      return wrap('document update', () => {
        let patch = client.patch(id).set(patchFields)
        if (toUnset.length) patch = patch.unset(toUnset)
        return patch.commit()
      })
    },

    /**
     * Publishes a post that so far exists only as a Studio draft (`drafts.<id>`), with freshly
     * imported content: creates the published document under the same `<id>` — the draft's own
     * fields as the base, the importer-managed fields from `doc` on top — and removes the draft,
     * in one transaction. `create` (not createOrReplace) fails with 409 if a published document
     * appeared meanwhile, so nothing is ever silently overwritten.
     */
    async publishDraft(id, draft, doc, { unset = [] } = {}) {
      const { _id: _draftId, _rev, _createdAt, _updatedAt, ...draftFields } = draft
      const { _id, _type, slug, region, ...patchFields } = doc
      const published = { ...draftFields, ...patchFields, _id: id, _type: 'post' }
      for (const f of unset) if (f === 'templateVariant' && !(f in patchFields)) delete published[f]
      // Guard first: the transaction aborts if the draft is no longer at the revision that was
      // read (and confirmed); `create` aborts it if a published copy appeared meanwhile.
      return revisionGuarded(id, () =>
        client
          .transaction()
          .patch(`drafts.${id}`, { ifRevisionID: _rev, unset: [REVISION_GUARD_FIELD] })
          .create(published)
          .delete(`drafts.${id}`)
          .commit(),
      )
    },

    /**
     * Deletes the exact document ID — the published document and its draft
     * counterpart, if one exists. Deleting an ID that does not exist is a
     * no-op (Sanity's delete mutation), not an error. Never touches any
     * other document.
     */
    async deletePost(id) {
      return wrap('document deletion', () => client.transaction().delete(id).delete(`drafts.${id}`).commit())
    },

    /**
     * Moves a published post to a new region. The document ID encodes region+slug (see
     * postDocumentId), so a region change can't be a patch — it creates the post under its new
     * ID and deletes `oldId` (plus its draft) in one Sanity transaction, so this can never
     * half-succeed (both happen, or neither does).
     *
     * `base` (the old document as read just before) keeps every field the importer doesn't manage
     * (related posts, reviewer, closing CTA, …): the new document is `base` with `newDoc`'s fields
     * on top, the same rule publishDraft uses. `ifRevisionID` (the old document's revision) and
     * `draftRev` (its Studio draft's revision, if one was read) make the transaction abort instead
     * of deleting a copy that was edited in Studio after it was read.
     */
    async migratePost(oldId, newDoc, { base, ifRevisionID, draftRev, unset = [] } = {}) {
      let created = newDoc
      if (base) {
        const { _id: _oldId, _rev, _createdAt, _updatedAt, ...baseFields } = base
        created = { ...baseFields, ...newDoc }
        for (const f of unset) if (f === 'templateVariant' && !(f in newDoc)) delete created[f]
      }
      try {
        let tx = client.transaction().create(created)
        if (ifRevisionID) tx = tx.patch(oldId, { ifRevisionID, unset: [REVISION_GUARD_FIELD] })
        tx = tx.delete(oldId)
        if (draftRev) tx = tx.patch(`drafts.${oldId}`, { ifRevisionID: draftRev, unset: [REVISION_GUARD_FIELD] })
        return await tx.delete(`drafts.${oldId}`).commit()
      } catch (err) {
        const status = err?.statusCode || err?.response?.statusCode
        if (status === 409) {
          throw new PublisherError(
            ifRevisionID
              ? `Could not move the post to ${newDoc._id}: either a post with that ID already exists, or ${oldId} (or its Studio draft) changed in Sanity after it was read. Nothing was changed. Fetch the latest content again, then apply.`
              : `A post with ID ${newDoc._id} already exists in Sanity. Nothing was changed.`,
            { code: ifRevisionID ? 'REVISION_CHANGED' : 'DUPLICATE', status: 409, recoverable: Boolean(ifRevisionID) },
          )
        }
        return wrap('region migration', () => Promise.reject(err))
      }
    },
  }
}
