/**
 * Imports an existing (already-published) Sanity post into the Publisher: generates a Google
 * Doc in the exact format blogDoc.mjs parses, then adds a History row pointing at both — after
 * which the EXISTING Re-update/Delete logic in pipeline.mjs (unmodified) just works on it, since
 * summarize()'s canReupdate/canDelete key off exactly documentId + sanityDocumentId.
 *
 * Only ever reads Sanity and writes Google Drive/Docs. Never calls
 * sanity.createPost/updatePost/deletePost — publishing/editing/deleting stay pipeline.mjs's job.
 */
import crypto from 'node:crypto'
import { buildDocPlan } from '../convert/fromPortableText.mjs'
import { writeDocContent } from '../google/docWriter.mjs'
import { postUrl } from '../parse/meta.mjs'
import { emptyStages } from './store.mjs'
import { PublisherError, withRetries } from '../util/misc.mjs'

// Published Sanity document ids only (drafts are never imported — see sanityGateway.listPosts).
const SANITY_ID = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/
// How long one import may hold its per-post lock. Long enough for creating + writing a Doc;
// short enough that a crashed import frees the post soon.
const IMPORT_LOCK_TTL_MS = 10 * 60000

export function createSanityImport(deps) {
  const { store, sanity, docs, format, config, logger } = deps

  /**
   * Idempotent: importing the same Sanity post twice is a no-op (returns the existing row) once
   * it has actually finished ('sanity_published'). A row left at 'importing' or 'failed' by a
   * previous crash is resumed in place — same history row, same Google Doc (created at most
   * once; writeDocContent itself wipes-and-rewrites, so re-running it after a partial write is
   * always safe) — rather than creating a duplicate.
   */
  async function importFromSanity(sanityId, user) {
    if (typeof sanityId !== 'string' || !SANITY_ID.test(sanityId) || sanityId.startsWith('drafts.')) {
      throw new PublisherError('Invalid Sanity post id.', { code: 'BAD_REQUEST', status: 400 })
    }
    // One import per post at a time (across instances: store.reserve is atomic in both stores).
    // Without it, two concurrent imports of the same post could each find no row and each create
    // their own Google Doc and history row.
    const key = `sanity-import:${sanityId}`
    const owner = crypto.randomUUID()
    const r = await store.reserve(key, owner, IMPORT_LOCK_TTL_MS)
    if (!r.acquired) throw new PublisherError('This post is already being imported. Wait a moment, then refresh the history.', { code: 'BUSY', status: 409 })
    try {
      return await importLocked(sanityId, user)
    } finally {
      try {
        await store.releaseReservation(key, owner)
      } catch (err) {
        // The lock expires by itself (IMPORT_LOCK_TTL_MS); never let this hide the import's result.
        logger.error('sanity import lock release failed', { sanityId, error: err.message })
      }
    }
  }

  async function importLocked(sanityId, user) {
    let job = await store.findBySanityId(sanityId)
    if (job && !['importing', 'failed'].includes(job.status)) return job

    const post = await sanity.getFullPost(sanityId)
    if (!post) throw new PublisherError('That Sanity post could not be found. It may have been deleted.', { code: 'NOT_FOUND', status: 404 })
    if (post._type !== 'post') throw new PublisherError('That Sanity document is not a blog post.', { code: 'BAD_REQUEST', status: 400 })

    const [authorName, categoryName, tagNames] = await Promise.all([
      sanity.getAuthorName(post.author?._ref),
      sanity.getCategoryName(post.primaryCategory?._ref),
      sanity.getTagNames((post.tags || []).map((t) => t._ref).filter(Boolean)),
    ])
    const plan = await buildDocPlan(post, { sanity, siteOrigin: config.siteOrigin, authorName, categoryName, tagNames })

    if (!job) job = await store.create({ createdBy: user, sanityDocumentId: sanityId, status: 'importing', stages: emptyStages() })

    try {
      let documentId = job.documentId
      if (!documentId) {
        documentId = await docs.createDocument({ title: plan.metadata.title || post.title || sanityId })
        // Recorded before writing any content — a crash past this point still has a traceable,
        // resumable row (and a Doc that will simply be wiped and rewritten on retry) instead of
        // an orphaned, unlinked Drive file.
        job = await store.update(job.id, { documentId, docUrl: `https://docs.google.com/document/d/${documentId}/edit` })
      }

      await writeDocContent(docs, documentId, plan, format)

      const stages = emptyStages()
      for (const k of Object.keys(stages)) stages[k] = { ...stages[k], state: 'skipped', message: 'Imported from Sanity', at: new Date().toISOString() }
      const updated = await withRetries(() =>
        store.update(job.id, {
          title: plan.metadata.title || post.title,
          slug: post.slug?.current || null,
          region: post.region || null,
          blogUrl: post.region && post.slug?.current ? postUrl(config.siteOrigin, post.region, post.slug.current) : null,
          publishedAt: post.publishedAt || null,
          importedFromSanity: true,
          unsupportedContent: plan.unsupported.length ? plan.unsupported : undefined,
          status: 'sanity_published',
          lastError: null,
          stages,
        }),
      )
      logger.info('sanity post imported', { job: job.id, sanityId, documentId, user, unsupported: plan.unsupported.length })
      return updated
    } catch (err) {
      // documentId/sanityDocumentId already recorded on the job (if we got that far) are left
      // untouched — a retried import (the findBySanityId check above) resumes from here instead
      // of creating a second Doc or a second history row. store.update() is synchronous for the
      // JSON store and a Promise for the Neon store — a plain try/catch handles both, unlike a
      // `.catch()` chain, which only works on the latter.
      try {
        await withRetries(() => store.update(job.id, { status: 'failed', lastError: { message: err.message, code: err.code, recoverable: true, stage: 'sanity-import' } }))
      } catch (recoveryErr) {
        logger.error('sanity import recovery update failed', { job: job.id, sanityId, user, error: recoveryErr.message })
      }
      logger.error('sanity import failed', { job: job.id, sanityId, user, error: err.message })
      throw err
    }
  }

  /** Read-only listing for the "Import existing Sanity posts" picker — see sanityGateway.listPosts. */
  async function listPosts(opts) {
    return sanity.listPosts(opts)
  }

  return { importFromSanity, listPosts }
}
