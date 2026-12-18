/**
 * Import → preview → publish to Sanity. The publisher does not deploy the website.
 *
 * Statuses: importing · ready (previewed, publishable) · invalid (has errors) ·
 * publishing · sanity_published (published document confirmed in Sanity) ·
 * failed (stopped; safe to retry unless it was a duplicate).
 *
 * Idempotency: the Sanity _id is deterministic (post-<region>-<slug>) and created
 * with create() (never createOrReplace), a per-job lock stops double clicks, and a
 * job that already created its document only re-confirms it on retry.
 */
import { extractDocumentId, canonicalDocUrl } from '../google/docUrl.mjs'
import { extractElements } from '../parse/extract.mjs'
import { parseBlogDocument } from '../parse/blogDoc.mjs'
import { normalizeMeta, postUrl, regionChangeRedirectRule } from '../parse/meta.mjs'
import { validateDraft } from '../validate.mjs'
import { collectHrefs, buildLinkMap, toPortableText } from '../convert/portableText.mjs'
import { listImages, probeImages, processImages } from '../images/imageProcessor.mjs'
import { buildPostDocument } from '../sanity/buildPost.mjs'
import { postDocumentId } from '../sanity/sanityGateway.mjs'
import { diffPost } from '../sanity/diffPost.mjs'
import { checkExistingPage } from '../siteCheck.mjs'
import { renderPreviewHtml, renderFaqHtml, renderSidebarCtaHtml } from '../preview.mjs'
import { PublisherError, redact, withRetries } from '../util/misc.mjs'

// Associates a thrown error with which analysis stage was running when it escaped
// analyzeDocument(), WITHOUT ever touching the error object itself — it must reach
// runAnalysis()'s catch exactly as thrown (same message/code/recoverable, and this must also
// work for a frozen/non-extensible Error, which a plain `err.stage = stage` assignment would
// either silently fail to set or throw on, in strict-mode ESM). A WeakMap keyed by the error
// object does this without mutation and without leaking (entries vanish once the error is
// unreachable). Module-level so analyzeDocument() (which records it) and runAnalysis() (which
// reads it, below) can both see it.
const analysisFailureStage = new WeakMap()

/**
 * Parses and checks a fetched Google Doc. Never writes anything.
 * deps: { format, siteOrigin, sanity, fetchImage, fetchImpl }
 */
export async function analyzeDocument(docJson, deps, { probe = true } = {}) {
  const { format } = deps
  const extracted = extractElements(docJson)
  const parts = parseBlogDocument(extracted, format)
  const norm = normalizeMeta(parts, format)
  const fields = norm.fields
  const check = validateDraft(fields, parts, format)
  const errors = [...parts.errors, ...norm.errors, ...check.errors]
  const warnings = [...parts.warnings, ...norm.warnings, ...check.warnings]

  // Any error that escapes one of these labelled blocks below is recorded (see
  // analysisFailureStage above) against which kind of analysis work was in progress — ordinary
  // parsing code above never goes through here, so a real parse-time throw still reports as
  // today. runAnalysis() uses this to report a failure here against the 'validate' stage instead
  // of mislabelling it as an 'extract' (parsing) failure — parsing already finished successfully
  // by the time any of this runs.
  const withStage = async (stage, fn) => {
    try {
      return await fn()
    } catch (err) {
      if (!analysisFailureStage.has(err)) analysisFailureStage.set(err, stage)
      throw err
    }
  }

  // References (author, category) and duplicates — Sanity is the source of truth.
  let authorId = null
  let categoryId = null
  let conflicts = []
  const tagIds = []
  const settle = async (fn) => {
    try {
      return await fn()
    } catch (err) {
      if (err instanceof PublisherError && !err.recoverable) errors.push(err.message)
      else throw err
      return null
    }
  }
  await withStage('lookup', async () => {
    if (fields.authorName) authorId = (await settle(() => deps.sanity.findAuthor(fields.authorName)))?._id || null
    if (fields.categoryName) categoryId = (await settle(() => deps.sanity.findCategory(fields.categoryName)))?._id || null
    if (fields.slug && fields.region) conflicts = (await deps.sanity.findConflicts(fields.region, fields.slug)) || []
    // Tags are optional and never block publishing — an unmatched name is a warning, not an error.
    for (const name of fields.tagNames || []) {
      const tag = deps.sanity.findTagByName ? await deps.sanity.findTagByName(name) : null
      if (tag) tagIds.push(tag._id)
      else warnings.push(`Tag "${name}" was not found in Sanity and was skipped. Create it in the Studio first, or fix the spelling.`)
    }
  })

  const blogUrl = fields.slug && fields.region ? postUrl(deps.siteOrigin, fields.region, fields.slug) : null

  const links = await withStage('links', async () =>
    buildLinkMap(collectHrefs(parts), format, (region, slug) => deps.sanity.findPostId(region, slug), (await deps.siteRoutes) || null), // Set, or a Promise of one (live sitemaps)
  )
  errors.push(...links.errors)

  // Internal-link quality checks (never block publishing — author awareness only).
  const siteLinkCount = [...links.map.values()].filter((d) => d._type === 'internalLink' || d._type === 'link').length
  const linkLimit = format.internalLinkLimit || 15
  if (siteLinkCount > linkLimit) warnings.push(`This post has ${siteLinkCount} internal/external links, more than the usual ${linkLimit}. Consider trimming.`)
  const destCounts = new Map()
  for (const [href, d] of links.map) {
    if (d._type !== 'internalLink' && d._type !== 'link') continue
    const key = d._type === 'internalLink' ? d.reference._ref : d.href
    destCounts.set(key, (destCounts.get(key) || 0) + 1)
  }
  for (const [dest, count] of destCounts) {
    if (count > 2) warnings.push(`The same destination (${dest}) is linked ${count} times in this post. Make sure each link adds value rather than repeating the same one.`)
  }

  const ctaCount = parts.body.filter((n) => n.type === 'cta').length

  let imageReport = []
  const imageItems = listImages(parts, fields)
  if (probe) {
    imageReport = await withStage('images', async () =>
      (await probeImages(imageItems, { fetchImage: deps.fetchImage })).map((r) => ({
        label: r.item.label,
        url: r.item.embedded ? '(embedded in Google Doc)' : r.item.url,
        previewUrl: r.item.url,
        alt: r.item.alt,
        ok: r.ok,
        error: r.error,
        width: r.width,
        height: r.height,
        bytes: r.bytes,
      })),
    )
    errors.push(...imageReport.filter((r) => !r.ok).map((r) => r.error))
  }

  // Preview conversion: images shown from their source URL.
  const previewImages = new Map(imageItems.filter((i) => i.role === 'body').map((i) => [i.node, { kind: 'external', url: i.url }]))
  const pt = toPortableText(parts, { linkMap: links.map, images: previewImages })
  warnings.push(...pt.warnings)

  return {
    parts,
    fields,
    authorId,
    categoryId,
    tagIds,
    conflicts,
    existing: resolveExisting(conflicts, fields, blogUrl),
    blogUrl,
    linkMap: links.map,
    imageItems,
    imageReport,
    errors: [...new Set(errors)],
    warnings: [...new Set(warnings)],
    preview: {
      fields,
      blogUrl,
      sanityDocumentId: fields.slug && fields.region ? postDocumentId(fields.region, fields.slug) : null,
      template: {
        value: fields.templateVariant,
        label: fields.templateVariant ? format.templateLabels?.[fields.templateVariant] || fields.templateVariant : null,
        fromDoc: fields.templateFromDoc,
      },
      bodyHtml: renderPreviewHtml(pt.body),
      faqHtml: renderFaqHtml(pt.inlineFaq),
      faqCount: pt.inlineFaq.length,
      sidebarCtaHtml: renderSidebarCtaHtml(parts.sidebarCta),
      hasSidebarCta: Boolean(parts.sidebarCta),
      images: imageReport,
      wordCount: check.wordCount,
      links: [...links.map.entries()].map(([href, d]) => ({ href, type: d._type, ...(d._type === 'link' ? { noFollow: d.noFollow, openInNewTab: d.openInNewTab } : { ref: d.reference._ref }) })),
      ctas: pt.body.map((b, i) => (b._type === 'cta' ? { position: i, title: b.title, buttonText: b.buttonText, buttonHref: b.buttonHref } : null)).filter(Boolean),
      ctaCount,
    },
  }
}

/**
 * Decides what publishing does with an import whose URL may already exist in Sanity, from the
 * findConflicts() rows (published + draft documents matching this region+slug, or sitting at its
 * predictable ID). Identity is the canonical URL: region AND slug — a global post and a US post
 * with the same slug never match each other (findConflicts filters by region; the predictable ID
 * encodes the region too).
 *
 *  - null                → nothing uses this URL: create a new post (unchanged behaviour)
 *  - { id, title, hasPublished, hasDraft } → exactly one post (its published and/or draft copy)
 *                          is this URL: update it in place, keeping its _id
 *  - { ambiguous, ids, message } → more than one document, or a document at this post's ID whose
 *                          own slug/region differ: refuse, never pick one arbitrarily
 */
export function resolveExisting(conflicts, { region, slug }, blogUrl) {
  if (!conflicts?.length) return null
  const byId = new Map()
  for (const c of conflicts) {
    const id = String(c._id).replace(/^drafts\./, '')
    const e = byId.get(id) || { id, title: null, hasPublished: false, hasDraft: false, publishedRev: null, draftRev: null, mismatch: false }
    if (String(c._id).startsWith('drafts.')) {
      e.hasDraft = true
      e.draftRev = c._rev || null
    } else {
      e.hasPublished = true
      e.publishedRev = c._rev || null
    }
    e.title = e.title || c.title || null
    if (c.region !== region || c.slug !== slug) e.mismatch = true
    byId.set(id, e)
  }
  const ids = conflicts.map((c) => c._id)
  const found = [...byId.values()]
  if (found.length > 1) {
    return { ambiguous: true, ids, message: `More than one Sanity post matches ${blogUrl}: ${ids.join(', ')}. Nothing was overwritten — remove the duplicate in Sanity Studio (or change the Slug in the Doc), then Re-validate.` }
  }
  const [e] = found
  if (e.mismatch) {
    return { ambiguous: true, ids, message: `Sanity document ${ids.join(', ')} sits at this post's ID but its slug or region no longer matches ${blogUrl}. Nothing was overwritten — fix it in Sanity Studio (or change the Slug in the Doc), then Re-validate.` }
  }
  const { mismatch, ...target } = e
  return target
}

/** Canonical URL identity used for publish reservations (see runPublish). */
export const reservationKey = (region, slug) => `post:${region}:${slug}`

const existingPostNote = (t) =>
  `This URL already exists in Sanity as "${t.title || t.id}" (${t.id}). Publishing will overwrite that post's content in place — same document ID and URL; fields this Doc doesn't manage (related posts, reviewer, closing CTA, …) are kept, and so is its publish date unless the Doc has a Publish Date line.` +
  (!t.hasPublished
    ? ' It is currently an unpublished Studio draft: publishing publishes it with this Doc\'s content and removes the draft — any unsaved Studio edits to the fields this Doc manages are lost. You will be asked to confirm.'
    : t.hasDraft
      ? ' It also has an unpublished Sanity Studio draft. Publishing PERMANENTLY DELETES that draft and any unsaved edits in it (they cannot be recovered). You will be asked to confirm.'
      : '')

export function createPipeline(deps) {
  const { store, logger, config } = deps
  // Guards pipeline.publish() itself (see below) — a synchronous, single-process lock, kept
  // exactly as before. It only ever runs against the local JSON store (production publishing on
  // Vercel goes through the Inngest function instead, which uses store.claim() for cross-instance
  // safety). Transient states the other flows below claim into — not 'publishing' itself, which
  // this Set already covers for callers in the same process.
  const locks = new Set()
  const BUSY_STATUSES = ['importing', 'publishing', 'revalidating', 'reupdate_fetching', 'reupdate_applying', 'deleting']
  const busy = () => new PublisherError('This job is busy.', { code: 'BUSY', status: 409 })
  // Recovery write that takes a job back out of a busy status after a failure. Retried, because a
  // job left in a busy status is refused by every other action (retry, re-update, delete). If it
  // still fails, that is logged and false is returned; the caller still reports its own error.
  const recover = async (id, patch) => {
    try {
      await withRetries(() => store.update(id, patch))
      return true
    } catch (err) {
      logger.error('recovery update failed — job may be stuck in a busy status', { job: id, error: redact(err?.message) })
      return false
    }
  }
  // How long a publish may hold its URL reservation without renewing it (it renews right before
  // writing to Sanity). Long enough for slow image uploads; short enough that a crashed publish
  // frees the URL soon. A job's own retry can always re-take its reservation immediately.
  const reservationTtlMs = deps.reservationTtlMs ?? 15 * 60000

  /**
   * The existing Sanity post this import will update, or null to create a new one. Adds a
   * blocking error to `a` (and returns null) when the match is ambiguous, or when another
   * history row already manages that post — two rows for one post would let Delete on either
   * remove the other's post, so the explicit Re-update on that row is the way to change it.
   */
  async function existingTarget(a, jobId) {
    const e = a.existing
    if (!e) return null
    if (e.ambiguous) {
      a.errors.unshift(e.message)
      return null
    }
    const other = await store.findBySanityId(e.id)
    if (other && other.id !== jobId && other.status !== 'deleted') {
      a.errors.unshift(`${a.blogUrl} is already managed in the publishing history as "${other.title || other.slug || e.id}" (${e.id}). Use Re-update on that entry to change it — its Google Doc is ${other.docUrl}.`)
      return null
    }
    return e
  }

  async function fetchDoc(documentId) {
    return deps.docs.getDocument(documentId)
  }

  /** Runs fetch → extract → validate and stores the preview on the job. */
  async function runAnalysis(job) {
    await store.stage(job.id, 'fetch', 'running')
    let docJson
    try {
      docJson = await fetchDoc(job.documentId)
    } catch (err) {
      await store.stage(job.id, 'fetch', 'failed', err.message)
      throw err
    }
    await store.stage(job.id, 'fetch', 'done', docJson.title || '')
    await store.stage(job.id, 'extract', 'running')
    await store.stage(job.id, 'validate', 'running')
    let a
    try {
      a = await analyzeDocument(docJson, deps)
    } catch (err) {
      if (analysisFailureStage.has(err)) {
        // Parsing itself already succeeded; the failure was in a later analysis step (a Sanity
        // lookup, link resolution, or image probing — see analyzeDocument()'s withStage above),
        // so report it against validate, not extraction. The original error (message, code,
        // recoverable) is untouched — only which stage is marked failed changes.
        await store.stage(job.id, 'extract', 'done')
        await store.stage(job.id, 'validate', 'failed', err.message)
      } else {
        await store.stage(job.id, 'extract', 'failed', err.message)
        await store.stage(job.id, 'validate', 'pending')
      }
      throw err
    }
    await store.stage(job.id, 'extract', 'done', `${a.parts.body.length} blocks, ${a.parts.faqs.length} FAQs`)

    const target = await existingTarget(a, job.id)
    if (target) {
      a.warnings.unshift(existingPostNote(target))
      a.preview.sanityDocumentId = target.id
      a.preview.existingPost = target
    }
    // A page that already exists on the website (e.g. a non-Sanity legacy post) must not be shadowed.
    if (a.blogUrl && !a.conflicts.length) {
      if (await checkExistingPage(a.blogUrl, { fetchImpl: deps.fetchImpl })) a.errors.unshift(`${a.blogUrl} already exists on the website. Choose another slug.`)
    }
    await store.stage(job.id, 'validate', a.errors.length ? 'failed' : 'done', a.errors.length ? `${a.errors.length} problem(s)` : `${a.warnings.length} warning(s)`)
    await store.update(job.id, {
      revisionId: docJson.revisionId || null,
      documentTitle: docJson.title || '',
      title: a.fields.title,
      slug: a.fields.slug,
      region: a.fields.region,
      blogUrl: a.blogUrl,
      preview: a.preview,
      errors: a.errors,
      warnings: a.warnings,
      status: a.errors.length ? 'invalid' : 'ready',
    })
    return a
  }

  /** Just records the job; the Google Doc isn't fetched yet. Used directly by importDoc below,
   * and (non-enumerably, see the bottom of this function) by the Inngest import function, which
   * creates the job synchronously from the HTTP request and runs the analysis itself durably. */
  async function createImportJob(rawUrl, user) {
    const documentId = extractDocumentId(rawUrl)
    const job = await store.create({ docUrl: canonicalDocUrl(documentId), documentId, createdBy: user })
    logger.info('import', { job: job.id, documentId, user })
    return job
  }

  async function importDoc(rawUrl, user) {
    const job = await createImportJob(rawUrl, user)
    try {
      await runAnalysis(job)
    } catch (err) {
      if (!(await recover(job.id, { status: 'failed', lastError: { message: err.message, code: err.code, recoverable: true, stage: 'import' } }))) throw err
    }
    return store.get(job.id)
  }

  /**
   * Re-reads the Google Doc and refreshes the preview (after the writer fixed something).
   * Claims the job atomically (store.claim) so a concurrent revalidate/reupdate/delete on the
   * same id is refused instead of racing — works across serverless instances, not just within
   * one process.
   */
  async function revalidate(id) {
    const job = await store.get(id)
    if (!job) throw new PublisherError('Job not found.', { code: 'NOT_FOUND', status: 404 })
    if (job.sanityDocumentId) throw new PublisherError('This post is already in Sanity; edit it in the Studio instead.', { code: 'ALREADY_PUBLISHED', status: 409 })
    if (BUSY_STATUSES.includes(job.status)) throw busy()
    const claimed = await store.claim(id, [job.status], { status: 'revalidating' })
    if (!claimed) throw busy()
    try {
      for (const k of Object.keys(claimed.stages)) await store.stage(id, k, 'pending')
      await runAnalysis(claimed)
      await store.update(id, { lastError: null })
    } catch (err) {
      if (!(await recover(id, { status: 'failed', lastError: { message: err.message, code: err.code, recoverable: true, stage: 'import' } }))) throw err
    }
    return store.get(id)
  }

  // Records a publish failure on the job. Every publish failure is retryable: a retry re-runs
  // validation from scratch, and writes to an existing post are revision-, confirmation- and
  // reservation-checked again on every attempt.
  const publishFailer = (id) => async (stage, err) => {
    await store.stage(id, stage, 'failed', err.message)
    await store.update(id, { status: 'failed', lastError: { message: err.message, code: err.code || 'ERROR', recoverable: true, stage } })
    logger.warn('publish failed', { job: id, stage, error: err.message })
  }

  async function runPublish(id, user) {
    const stored = await store.get(id)
    // Snapshot: the JSON store returns its live object, and the confirmation must be the one
    // that was in place when this run started.
    const job = { ...stored, publishConfirm: stored.publishConfirm ? { ...stored.publishConfirm } : null }
    const fail = publishFailer(id)

    // 1. Fresh copy of the document; it must be the version that was previewed.
    await store.stage(id, 'fetch', 'running')
    let docJson
    try {
      docJson = await fetchDoc(job.documentId)
    } catch (err) {
      return fail('fetch', err)
    }
    if (job.revisionId && docJson.revisionId && docJson.revisionId !== job.revisionId) {
      return fail('fetch', new PublisherError('The Google Doc was edited after the preview. Click "Re-validate" to refresh the preview, check it, then publish.', { code: 'DOC_CHANGED' }))
    }
    await store.stage(id, 'fetch', 'done')

    // 2–3. Extract + validate again (images are fully processed in step 4).
    await store.stage(id, 'extract', 'running')
    let a
    try {
      a = await analyzeDocument(docJson, deps, { probe: false })
    } catch (err) {
      return fail('extract', err)
    }
    await store.stage(id, 'extract', 'done')
    await store.stage(id, 'validate', 'running')

    // Reserve the canonical URL before deciding anything about who owns it: from here until
    // ownership (sanityDocumentId) is recorded below, no other job can publish this URL, so the
    // ownership check in existingTarget() can't race another publish. Released in `finally`.
    const key = a.fields.region && a.fields.slug ? reservationKey(a.fields.region, a.fields.slug) : null
    if (key) {
      const r = await store.reserve(key, id, reservationTtlMs)
      if (!r.acquired) {
        return fail('validate', new PublisherError(`Another publish for ${a.blogUrl} is running right now (job ${r.holder}). Nothing was written. Wait for it to finish, then retry.`, { code: 'URL_BUSY', recoverable: true }))
      }
    }
    try {
      return await publishReserved(id, user, job, a, key)
    } finally {
      if (key) await store.releaseReservation(key, id)
    }
  }

  async function publishReserved(id, user, job, a, key) {
    const fail = publishFailer(id)
    // Right before any Sanity write: still ours? If the reservation expired and another job took
    // it over, stop without writing — that job now owns the URL.
    const stillReserved = async () => !key || (await store.renewReservation(key, id, reservationTtlMs))
    const lost = () => new PublisherError(`This publish took longer than its ${Math.round(reservationTtlMs / 60000)}-minute reservation on ${a.blogUrl}, and another job may now be publishing it. Nothing was written. Retry.`, { code: 'RESERVATION_LOST', recoverable: true })

    let docId = postDocumentId(a.fields.region, a.fields.slug)
    let adopt = null
    let target = null
    if (a.conflicts.length) {
      // Crash recovery: this job started creating exactly this document and died before recording it.
      const started = job.createAttemptAt ? new Date(job.createAttemptAt).getTime() : 0
      const mine = a.conflicts.length === 1 && a.conflicts[0]._id === docId && started && new Date(a.conflicts[0]._createdAt).getTime() >= started - 60000 && a.conflicts[0].title === a.fields.title
      if (mine) adopt = a.conflicts[0]
      else {
        // The URL already exists: update that post in place (same _id), or refuse if ambiguous.
        target = await existingTarget(a, id)
        if (target) docId = target.id
      }
    }
    // What the user saw and confirmed must still be what is there: an existing post that
    // appeared, disappeared or was replaced since the preview needs a fresh preview first.
    const expected = job.preview?.existingPost || null
    if (!adopt && !a.errors.length && (target?.id || null) !== (expected?.id || null)) {
      a.errors.unshift(
        target
          ? `${a.blogUrl} now exists in Sanity (${target.id}), but the preview was for a new post. Nothing was written. Click Re-validate to review the update, then publish.`
          : `The post this preview would update (${expected.id}) is no longer in Sanity. Nothing was written. Click Re-validate, then publish.`,
      )
      a.existing = { ...(a.existing || {}), changed: true }
    }
    if (a.errors.length) {
      await store.update(id, { errors: a.errors, warnings: a.warnings })
      const code = a.existing?.ambiguous ? 'AMBIGUOUS' : a.existing?.changed ? 'TARGET_CHANGED' : 'INVALID'
      return fail('validate', new PublisherError(a.errors[0], { code, recoverable: true }))
    }
    await store.stage(id, 'validate', 'done')

    if (!adopt) {
      // 4. Images
      await store.stage(id, 'images', 'running')
      const imgs = await processImages(a.imageItems, {
        fetchImage: deps.fetchImage,
        uploadImage: (buf, o) => deps.sanity.uploadImage(buf, o),
        format: deps.format,
        onProgress: (m) => store.stage(id, 'images', 'running', m),
      })
      if (imgs.errors.length) return fail('images', new PublisherError(imgs.errors.join(' · '), { code: 'IMAGE_FAILED', recoverable: true }))
      await store.stage(id, 'images', 'done', `${a.imageItems.length} image(s)`)

      // 5. Portable Text
      await store.stage(id, 'convert', 'running')
      const pt = toPortableText(a.parts, { linkMap: a.linkMap, images: imgs.bodyImages })
      if (pt.errors.length) return fail('convert', new PublisherError(pt.errors.join(' · '), { code: 'CONVERT_FAILED' }))
      await store.stage(id, 'convert', 'done', `${pt.body.length} blocks`)

      // 6. Create (published ID → published document), or update the existing post in place.
      await store.stage(id, 'create', 'running', target ? `Updating existing post ${docId}` : '')
      const doc = buildPostDocument({ fields: a.fields, authorId: a.authorId, categoryId: a.categoryId, tagIds: a.tagIds, body: pt.body, inlineFaq: pt.inlineFaq, images: imgs, sidebarCta: a.parts.sidebarCta })
      if (!(await stillReserved())) return fail('create', lost())
      if (target) {
        try {
          await updateExisting(id, job, docId, doc, a.fields, expected)
        } catch (err) {
          return fail('create', err)
        }
        await store.stage(id, 'create', 'done', `Updated existing post ${docId}`)
      } else {
        await store.update(id, { createAttemptAt: new Date().toISOString() })
        try {
          await deps.sanity.createPost(doc)
        } catch (err) {
          return fail('create', err)
        }
        await store.stage(id, 'create', 'done', doc._id)
      }
    } else {
      for (const k of ['images', 'convert']) await store.stage(id, k, 'skipped', 'Already done by an earlier attempt')
      await store.stage(id, 'create', 'done', `${docId} (recovered from an earlier attempt)`)
    }

    // 7. Confirm it is visible to the published perspective (what the website build reads).
    // Ownership (sanityDocumentId) is recorded on every path below before the reservation is
    // released by runPublish's `finally`.
    await store.stage(id, 'publish', 'running')
    let published = null
    try {
      published = await deps.sanity.getPublished(docId)
    } catch (err) {
      // The document exists; only the read-back failed. Record the ID so a retry never re-creates it.
      await store.update(id, { sanityDocumentId: docId })
      return fail('publish', err)
    }
    if (!published) {
      await store.update(id, { sanityDocumentId: docId })
      return fail('publish', new PublisherError('Sanity accepted the document but it is not readable as published yet. Retry in a minute.', { code: 'PUBLISH_CHECK', recoverable: true }))
    }
    await store.stage(id, 'publish', 'done', 'Published in Sanity')
    await store.update(id, {
      sanityDocumentId: docId,
      title: a.fields.title,
      slug: a.fields.slug,
      region: a.fields.region,
      blogUrl: a.blogUrl,
      publishedAt: new Date().toISOString(),
      publishedBy: user,
      status: 'sanity_published',
      lastError: null,
      publishConfirm: null,
      ...(target ? { updatedExistingPost: true } : {}),
    })
    logger.info('sanity published', { job: id, docId, user, updatedExisting: Boolean(target) })
  }

  /**
   * Writes an import into the existing post `id` (resolved by resolveExisting during validate).
   * Re-reads both copies right before writing and refuses unless:
   *  - each still is this exact URL (a document renamed or moved meanwhile is never overwritten);
   *  - the published copy is still at the revision the preview showed (newer Studio edits are
   *    never overwritten — Re-validate shows them first);
   *  - any Studio draft is exactly the revision the user confirmed discarding. A draft that
   *    appeared or changed after the confirmation stops the publish and asks again.
   * The write itself repeats the revision checks atomically (ifRevisionID, see sanityGateway).
   * Patches only the importer-managed fields (same mapping as Re-update); the post keeps its
   * publishedAt unless the Doc gives a Publish Date.
   */
  async function updateExisting(jobId, job, id, doc, fields, expected) {
    const [published, draft] = await Promise.all([deps.sanity.getFullPost(id), deps.sanity.getFullPost(`drafts.${id}`)])
    const live = published || draft
    if (!live) throw new PublisherError(`The existing post ${id} is no longer in Sanity. Nothing was written. Click Re-validate, then publish again.`, { code: 'TARGET_CHANGED', recoverable: true })
    for (const d of [published, draft]) {
      if (d && (d.region !== fields.region || d.slug?.current !== fields.slug)) {
        throw new PublisherError(`${d._id} no longer has this post's slug/region (it changed in Sanity). Nothing was overwritten — click Re-validate.`, { code: 'TARGET_CHANGED', recoverable: true })
      }
    }
    if (Boolean(published) !== Boolean(expected?.hasPublished) || (published && (published._rev || null) !== (expected.publishedRev || null))) {
      throw new PublisherError(`${id} was changed in Sanity after the preview${published ? '' : ' (its published copy was removed)'}. Nothing was overwritten. Click Re-validate to review the latest version, then publish.`, { code: 'REVISION_CHANGED', recoverable: true })
    }
    if (draft && job.publishConfirm?.discardDraftRev !== draft._rev) {
      // Never delete a draft the user hasn't confirmed at this exact revision. Refresh the
      // preview so the next attempt's confirmation names it.
      const existingPost = { ...expected, hasDraft: true, draftRev: draft._rev }
      await store.update(jobId, {
        preview: { ...job.preview, existingPost },
        warnings: [existingPostNote(existingPost), ...(job.warnings || []).filter((w) => !w.startsWith('This URL already exists in Sanity'))],
      })
      throw new PublisherError(
        `${expected?.hasDraft ? 'The Sanity Studio draft of this post changed after you confirmed' : 'A Sanity Studio draft of this post appeared after the preview'}. Publishing would permanently discard its unsaved edits, so nothing was written. Click "Retry publish" to review and confirm.`,
        { code: 'DRAFT_CONFIRMATION_REQUIRED', recoverable: true },
      )
    }
    // M2: keep the post's existing publish date unless the Doc sets one explicitly.
    if (!fields.publishedAt && live.publishedAt) doc.publishedAt = live.publishedAt
    // Template: same rule as Re-update — a "Template: Default" line clears the field.
    const unset = fields.templateFromDoc && fields.templateVariant === 'default' && live.templateVariant ? ['templateVariant'] : []
    if (published) await deps.sanity.updatePost(id, doc, { unset, ifRevisionID: published._rev, discardDraftRev: draft ? draft._rev : undefined })
    else await deps.sanity.publishDraft(id, draft, doc, { unset })
  }

  /**
   * Stores what the user confirmed in the Publish dialog — which Studio draft revision (if any)
   * may be discarded. Read by updateExisting(); a draft at any other revision is never deleted.
   */
  async function recordPublishConfirmation(id, user, { discardDraftRev = null } = {}) {
    if (discardDraftRev !== null && (typeof discardDraftRev !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(discardDraftRev))) {
      throw new PublisherError('Invalid draft confirmation.', { code: 'BAD_REQUEST', status: 400 })
    }
    const job = await store.get(id)
    if (!job) throw new PublisherError('Job not found.', { code: 'NOT_FOUND', status: 404 })
    // Never change the confirmation under a publish that is already running.
    if (BUSY_STATUSES.includes(job.status) || locks.has(id)) throw new PublisherError('Publishing is already running for this blog.', { code: 'BUSY', status: 409 })
    // Same rules publish itself applies — never write a confirmation onto a job that can't publish.
    const problem = checkPublishable(job)
    if (problem) throw problem
    await store.update(id, { publishConfirm: { discardDraftRev, by: user, at: new Date().toISOString() } })
  }

  /**
   * The status rules for whether a job can be published right now — pulled out so the Inngest
   * publish function (Batch 2) can apply exactly the same rules before it claims the job, without
   * duplicating them. Returns a PublisherError to throw, or null if publishing may proceed.
   */
  function checkPublishable(job) {
    if (job.status === 'sanity_published' || (job.sanityDocumentId && job.stages.publish.state === 'done')) {
      return new PublisherError('This blog is already published in Sanity. Edit it in Sanity Studio.', { code: 'ALREADY_PUBLISHED', status: 409 })
    }
    if (job.status === 'invalid') return new PublisherError('Fix the problems listed in the preview, then click Re-validate.', { code: 'INVALID', status: 422 })
    if (job.status === 'failed' && job.lastError && !job.lastError.recoverable) {
      return new PublisherError(`This job cannot be retried: ${job.lastError.message}`, { code: 'NOT_RECOVERABLE', status: 409 })
    }
    if (!['ready', 'failed'].includes(job.status)) return new PublisherError(`Cannot publish a job in status "${job.status}".`, { code: 'BAD_STATE', status: 409 })
    return null
  }

  async function resetStagesForPublish(id, job) {
    for (const k of Object.keys(job.stages)) if (!(job.sanityDocumentId && k === 'create')) await store.stage(id, k, 'pending')
  }

  /** Document already exists from an earlier attempt: confirm it, never create it again. */
  async function confirmAlreadyPublished(id, job) {
    const published = await deps.sanity.getPublished(job.sanityDocumentId).catch(() => null)
    if (!published) {
      await store.update(id, { status: 'failed', lastError: { message: 'The Sanity document is still not readable as published.', code: 'PUBLISH_CHECK', recoverable: true, stage: 'publish' } })
      return
    }
    for (const k of ['fetch', 'extract', 'validate', 'images', 'convert', 'create']) await store.stage(id, k, 'skipped', 'Done by an earlier attempt')
    await store.stage(id, 'publish', 'done', 'Published in Sanity')
    await store.update(id, { status: 'sanity_published', publishedAt: job.publishedAt || new Date().toISOString(), lastError: null })
  }

  /**
   * Starts publishing in the background. Returns the job immediately (202). Single-process only
   * (see the `locks` comment above) — this is the local/Render entry point; production
   * publishing on Vercel goes through the Inngest publish function instead, which applies
   * checkPublishable() + store.claim() for cross-instance safety.
   */
  function publish(id, user) {
    const job = store.get(id)
    if (!job) throw new PublisherError('Job not found.', { code: 'NOT_FOUND', status: 404 })
    if (locks.has(id) || job.status === 'publishing') throw new PublisherError('Publishing is already running for this blog.', { code: 'BUSY', status: 409 })
    const problem = checkPublishable(job)
    if (problem) throw problem

    locks.add(id)
    // Inlined synchronously (not the shared resetStagesForPublish helper, which awaits each
    // store.stage() call for the async/Neon path): this entry point only ever runs against the
    // synchronous JSON store, and awaiting here would let store.update() below run out of order.
    for (const k of Object.keys(job.stages)) if (!(job.sanityDocumentId && k === 'create')) store.stage(id, k, 'pending')
    store.update(id, { status: 'publishing', lastError: null })
    const run = job.sanityDocumentId ? confirmAlreadyPublished(id, job) : runPublish(id, user)
    const done = run
      .catch(async (err) => {
        logger.error('publish crashed', { job: id, error: err.message })
        // recover() never throws, so `done` can't become an unhandled rejection (nothing awaits it).
        await recover(id, { status: 'failed', lastError: { message: err.message, code: 'CRASH', recoverable: true, stage: 'unknown' } })
      })
      .finally(() => locks.delete(id))
    return { job: store.get(id), done }
  }

  /**
   * Re-update, step 1: re-fetches the Doc for an already-published blog,
   * runs it through the same analyse pipeline as Import, and stores the
   * result as `pendingUpdate` on the job — a diff against the live Sanity
   * document plus a preview, for review. Writes nothing to Sanity.
   */
  async function fetchForReupdate(id, user) {
    const job = await store.get(id)
    if (!job) throw new PublisherError('Job not found.', { code: 'NOT_FOUND', status: 404 })
    if (!job.sanityDocumentId) throw new PublisherError('This blog has not been published yet; use Import/Publish instead.', { code: 'NOT_PUBLISHED', status: 409 })
    if (BUSY_STATUSES.includes(job.status)) throw busy()
    // Snapshot the status as a primitive before claiming: store.get()/claim() may hand back the
    // same live object the store holds internally (true for the JSON store), so claim()'s own
    // mutation would otherwise silently change `job.status` out from under us too.
    const priorStatus = job.status
    const priorUpdatedAt = job.updatedAt
    const claimed = await store.claim(id, [priorStatus], { status: 'reupdate_fetching' })
    if (!claimed) throw busy()
    let restored = false
    try {
      const existing = await deps.sanity.getFullPost(job.sanityDocumentId)
      if (!existing) throw new PublisherError('The Sanity document could not be found. It may have been deleted.', { code: 'NOT_FOUND', status: 404 })
      const docJson = await fetchDoc(job.documentId)
      const a = await analyzeDocument(docJson, deps)
      const errors = [...a.errors]
      const warnings = [...a.warnings]
      if (a.fields.slug && a.fields.slug !== job.slug) {
        errors.unshift(
          `The Doc's Slug ("${a.fields.slug}") no longer matches the published slug ("${job.slug}"). Re-update never changes the slug or URL — fix the Slug line in the Doc back to "${job.slug}", or change the slug directly in Sanity Studio instead.`,
        )
      }
      // Region CAN change (unlike slug) — applyReupdate moves the post to a new Sanity document
      // and a new URL. a.conflicts was just looked up for the Doc's region+slug (see
      // analyzeDocument), so when the region is changing it tells us whether the destination is
      // actually free; when it isn't changing, a.conflicts is just this job's own document.
      if (a.fields.region && a.fields.region !== job.region) {
        if (a.conflicts.length) {
          errors.unshift(
            `Can't move this post to region "${a.fields.region}": a post already exists there with this slug (${a.conflicts.map((c) => c._id).join(', ')}). Change the Slug, or fix the Region line back to "${job.region}".`,
          )
        } else {
          warnings.unshift(
            `Region is changing from "${job.region}" to "${a.fields.region}". Applying this moves the post to ${a.blogUrl} — the old URL (${postUrl(deps.siteOrigin, job.region, job.slug)}) will stop working until a redirect is added for it.`,
          )
        }
      }
      const diff = diffPost(existing, a)
      restored = true
      return await store.update(id, {
        status: priorStatus,
        pendingUpdate: {
          fetchedAt: new Date().toISOString(),
          fetchedBy: user,
          revisionId: docJson.revisionId || null,
          errors: [...new Set(errors)],
          warnings,
          diff,
          preview: a.preview,
        },
      })
    } finally {
      // Nothing of substance happened — restore the exact pre-claim snapshot (status AND its
      // timestamp), so a failed fetch leaves the entry byte-for-byte as it was.
      if (!restored) await recover(id, { status: priorStatus, updatedAt: priorUpdatedAt })
    }
  }

  /**
   * Re-update, step 2: applies the content fetched by fetchForReupdate to
   * the existing Sanity document (sanity.updatePost — a `.patch().set()`,
   * never a replace, so fields the importer doesn't manage are untouched).
   * Re-fetches and re-validates the Doc one more time immediately before
   * writing (same discipline as runPublish), refusing if it changed since
   * the fetch, or if the slug/region drifted.
   */
  async function applyReupdate(id, user) {
    const job = await store.get(id)
    if (!job) throw new PublisherError('Job not found.', { code: 'NOT_FOUND', status: 404 })
    if (!job.sanityDocumentId) throw new PublisherError('This blog has not been published yet.', { code: 'NOT_PUBLISHED', status: 409 })
    if (!job.pendingUpdate) throw new PublisherError('Fetch the latest content first.', { code: 'NO_PENDING_UPDATE', status: 409 })
    if (job.pendingUpdate.errors?.length) throw new PublisherError('Fix the problems shown in the preview, then fetch the latest content again.', { code: 'INVALID', status: 422 })
    if (BUSY_STATUSES.includes(job.status)) throw busy()
    const priorStatus = job.status // snapshot before claim() mutates the (possibly shared) job object
    const claimed = await store.claim(id, [priorStatus], { status: 'reupdate_applying' })
    if (!claimed) throw busy()
    // Throws synchronously so a bare `fail(...)` statement aborts the calling line immediately
    // (no `await`/`return` needed at each call site, matching the checks below). The actual DB
    // write (status restore + a failed updateHistory entry) happens once, in the outer catch —
    // for both this helper's throws and any other unexpected error.
    const fail = (message, code) => {
      throw new PublisherError(message, { code: code || 'ERROR', recoverable: true })
    }
    try {
      const pending = job.pendingUpdate
      let docJson
      try {
        docJson = await fetchDoc(job.documentId)
      } catch (err) {
        fail(err.message, err.code)
      }
      if (pending.revisionId && docJson.revisionId && docJson.revisionId !== pending.revisionId) {
        fail('The Google Doc was edited after you fetched it. Fetch the latest content again before applying the update.', 'DOC_CHANGED')
      }
      let a
      try {
        a = await analyzeDocument(docJson, deps, { probe: false })
      } catch (err) {
        fail(err.message, err.code)
      }
      if (a.fields.slug !== job.slug) fail(`The Doc's Slug no longer matches the published slug ("${job.slug}"). Re-update does not change the slug.`, 'SLUG_CHANGED')
      const regionChanged = a.fields.region !== job.region
      // Region CAN change (unlike slug) — see fetchForReupdate above. a.conflicts was just looked
      // up for the Doc's (possibly new) region+slug; when the region is changing, a non-empty
      // result means a different post already occupies the destination, so this must not proceed.
      if (regionChanged && a.conflicts.length) {
        fail(`Can't move this post to region "${a.fields.region}": a post already exists there with this slug (${a.conflicts.map((c) => c._id).join(', ')}).`, 'DUPLICATE')
      }
      if (a.errors.length) fail(a.errors[0], 'INVALID')

      const existing = await deps.sanity.getFullPost(job.sanityDocumentId)
      if (!existing) fail('The Sanity document no longer exists. It may have been deleted.', 'NOT_FOUND')

      const imgs = await processImages(a.imageItems, { fetchImage: deps.fetchImage, uploadImage: (buf, o) => deps.sanity.uploadImage(buf, o), format: deps.format })
      if (imgs.errors.length) fail(imgs.errors.join(' · '), 'IMAGE_FAILED')

      const pt = toPortableText(a.parts, { linkMap: a.linkMap, images: imgs.bodyImages })
      if (pt.errors.length) fail(pt.errors.join(' · '), 'CONVERT_FAILED')

      // When the region changed, buildPostDocument already computed doc._id from the NEW
      // region+slug (see postDocumentId) — different from job.sanityDocumentId.
      const doc = buildPostDocument({ fields: a.fields, authorId: a.authorId, categoryId: a.categoryId, tagIds: a.tagIds, body: pt.body, inlineFaq: pt.inlineFaq, images: imgs, sidebarCta: a.parts.sidebarCta })

      // Template: a Template line in the Doc wins (Default clears the field, like every
      // default post); no Template line leaves the post's current template as it is. Applies to
      // both the in-place patch and migratePost (which carries the old document's fields over).
      const unset = a.fields.templateFromDoc && a.fields.templateVariant === 'default' && existing.templateVariant ? ['templateVariant'] : []
      // Snapshot before store.update() below — for the JSON store, `job` is the SAME object the
      // store holds internally, so that call mutates `job.region` in place too; reading it after
      // would silently report the new region as both the "from" and "to" value.
      const oldRegion = job.region
      try {
        // A region change can't be a patch — the document ID itself changes (it encodes
        // region+slug) — so it moves to a new document instead (see sanityGateway.migratePost).
        // Both writes are revision-guarded against `existing` (read just above): a Studio edit
        // made after that read makes Sanity reject the write instead of silently losing it.
        if (regionChanged) {
          const draft = await deps.sanity.getFullPost(`drafts.${job.sanityDocumentId}`)
          await deps.sanity.migratePost(job.sanityDocumentId, doc, { base: existing, ifRevisionID: existing._rev, draftRev: draft?._rev, unset })
        } else await deps.sanity.updatePost(job.sanityDocumentId, doc, { unset, ifRevisionID: existing._rev })
      } catch (err) {
        fail(err.message, err.code)
      }

      const updated = await store.update(id, {
        status: priorStatus,
        title: a.fields.title,
        region: a.fields.region,
        // Only a region change moves the post to a new ID (doc._id, see migratePost). An in-place
        // patch keeps the document it patched — which need not be the predictable post-<region>-<slug>
        // ID (posts made in Studio, imported from Sanity, or updated in place by an import).
        sanityDocumentId: regionChanged ? doc._id : job.sanityDocumentId,
        blogUrl: a.blogUrl,
        pendingUpdate: null,
        lastUpdatedAt: new Date().toISOString(),
        lastUpdatedBy: user,
        updateHistory: [...(job.updateHistory || []), { at: new Date().toISOString(), by: user, status: 'applied' }],
      })
      logger.info('blog re-updated', { job: id, docId: regionChanged ? doc._id : job.sanityDocumentId, user, regionChanged })
      // The old URL isn't touched automatically — this tool never writes to the website repo
      // (where public/.htaccess lives) — so the exact redirect line to add by hand is handed
      // back here instead, the same way the website's own existing region-change redirects
      // were written (see public/.htaccess's "US blog posts moved to global" block).
      return regionChanged
        ? { ...updated, message: `Region changed from "${oldRegion}" to "${a.fields.region}". The post moved to ${a.blogUrl} — add this to the website's public/.htaccess so the old URL redirects there: ${regionChangeRedirectRule(deps.siteOrigin, oldRegion, a.fields.region, job.slug)}` }
        : updated
    } catch (err) {
      await recover(id, {
        status: priorStatus,
        updateHistory: [...(job.updateHistory || []), { at: new Date().toISOString(), by: user, status: 'failed', error: err.message }],
      })
      throw err
    }
  }

  /**
   * Two paths, chosen ONLY from the stored history entry (never from anything the
   * browser sends):
   *
   * A. No sanityDocumentId (import/validation/publish failed before a document was
   *    recorded, or a previously deleted entry): removes just this history entry and
   *    its stored data (preview, pendingUpdate, stages). Makes no Sanity call at all.
   *
   * B. Has a sanityDocumentId: deletes ONLY that exact Sanity document (+ its draft),
   *    after confirming the live document's own _id/slug/region still match this
   *    entry (never by title alone). The entry is marked deleted only after Sanity
   *    confirms the delete; any failure leaves the entry exactly as it was — EXCEPT
   *    when the document is already gone (getFullPost() returns null): that is not a
   *    failure to recover from, it is confirmation there is nothing left to delete in
   *    Sanity, so the stale history entry is removed instead (same as Case A), without
   *    ever calling sanity.deletePost(). Any other error from getFullPost() itself
   *    (network/permission/etc.) is NOT treated as "missing" — it falls through to the
   *    same restore-and-rethrow handling as every other failure below.
   *
   * Never deletes the original Google Doc, another history entry or another Sanity document.
   */
  async function deletePost(id, user) {
    const job = await store.get(id)
    if (!job) throw new PublisherError('Job not found.', { code: 'NOT_FOUND', status: 404 })
    if (BUSY_STATUSES.includes(job.status)) {
      throw new PublisherError('This blog is still being processed. Wait for it to finish, then delete it.', { code: 'BUSY', status: 409 })
    }
    if (!job.sanityDocumentId) {
      // Case A — history only.
      await store.remove(id, { removedBy: user, reason: 'history-entry-deleted' })
      logger.info('history entry deleted', { job: id, status: job.status, documentId: job.documentId, user })
      return { id, removed: true }
    }
    const priorStatus = job.status // snapshot before claim() mutates the (possibly shared) job object
    const priorUpdatedAt = job.updatedAt
    const claimed = await store.claim(id, [priorStatus], { status: 'deleting' })
    if (!claimed) throw busy()
    try {
      const docId = job.sanityDocumentId
      const existing = await deps.sanity.getFullPost(docId)
      if (!existing) {
        // Recovery, not failure: the Sanity document is already gone (e.g. deleted directly
        // in Sanity Studio, outside the publisher). There is nothing left to delete there —
        // remove the now-stale history entry the same way Case A does, with the same audit
        // tombstone, instead of leaving the entry stuck forever on a delete that can never
        // succeed.
        await store.remove(id, { removedBy: user, reason: 'sanity-document-already-missing' })
        logger.info('stale history entry removed (Sanity document already missing)', { job: id, docId, user })
        return { id, removed: true, message: 'The Sanity document was already deleted outside the publisher. The stale history entry has been removed; no Sanity document was deleted by this action.' }
      }
      if (existing._id !== docId || existing.slug?.current !== job.slug || existing.region !== job.region) {
        throw new PublisherError('The Sanity document no longer matches this history entry (its slug or region changed). Refusing to delete for safety — check it manually in Sanity Studio.', { code: 'IDENTITY_MISMATCH', status: 409 })
      }
      await deps.sanity.deletePost(docId)
      const updated = await store.update(id, {
        status: 'deleted',
        sanityDocumentId: null,
        pendingUpdate: null,
        lastError: null,
        deletedAt: new Date().toISOString(),
        deletedBy: user,
        deletedDocumentId: docId,
      })
      logger.info('blog deleted', { job: id, docId, user })
      // The website is a static export (pages are built once and manually uploaded — see
      // docs/knowledge/redirects-deploy.md in the website repo) — deleting the Sanity document
      // never removes an already-built page, so the live URL keeps answering until the website
      // is rebuilt and redeployed. Never claim a 404 that hasn't actually happened yet.
      return { ...updated, message: 'The Sanity document was deleted. The live URL will keep returning its current page until the website is rebuilt and redeployed — this tool does not do that.' }
    } catch (err) {
      // The delete didn't go through — restore the exact pre-claim snapshot so the entry stays
      // byte-for-byte as it was, not just logically unchanged.
      await recover(id, { status: priorStatus, updatedAt: priorUpdatedAt })
      throw err
    }
  }

  const api = { importDoc, revalidate, publish, fetchForReupdate, applyReupdate, deletePost }
  // Non-enumerable: available to src/inngest/functions.mjs (which reuses this same business
  // logic inside durable, cross-instance-safe Inngest functions) without appearing in
  // Object.keys(pipeline) — the pipeline's public surface, asserted by a test, stays unchanged.
  for (const [name, fn] of Object.entries({ runAnalysis, runPublish, createImportJob, checkPublishable, resetStagesForPublish, confirmAlreadyPublished, recordPublishConfirmation })) {
    Object.defineProperty(api, name, { value: fn, enumerable: false })
  }
  return api
}
