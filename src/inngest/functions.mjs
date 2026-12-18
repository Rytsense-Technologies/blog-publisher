/**
 * Durable Inngest functions for document import/analysis and publishing — the two flows that
 * can't survive on Vercel as fire-and-forget background promises (a serverless function stops
 * running once its response is sent). Both reuse the exact same pipeline logic the local/Render
 * HTTP routes call directly (src/jobs/pipeline.mjs's non-enumerable runAnalysis/runPublish/
 * checkPublishable/etc.) — Inngest only adds durable scheduling, retries, and (via `singleton`)
 * duplicate-execution protection around it.
 *
 * createImportHandler/createPublishHandler are exported separately from createInngestFunctions
 * so tests can call the handler logic directly with a fake `step`, without needing a real
 * Inngest client or runtime.
 */
import { inngest } from './client.mjs'
import { redact, withRetries } from '../util/misc.mjs'

/**
 * Marks a job "failed" (recoverable) if it is still sitting in the busy status a run put it in.
 * Used when a run ends without having recorded an outcome itself — its process was killed (e.g. a
 * function timeout) or its own recovery write failed — so the job never stays stuck in
 * "importing"/"publishing", which no other path (retry, delete) accepts. Never touches a job that
 * has already moved on to another status.
 */
export async function markStuckJobFailed({ store, logger, jobId, busyStatus, stage, message, code }) {
  const job = await store.get(jobId)
  if (!job || job.status !== busyStatus) return false
  const lastError = { message: redact(message), code, recoverable: true, stage }
  await withRetries(() => store.update(jobId, { status: 'failed', lastError }))
  logger.warn('stuck job marked failed', { job: jobId, busyStatus, code })
  return true
}

export function createImportHandler({ pipeline, store, logger }) {
  return async function importAndAnalyzeHandler({ event, step }) {
    const { jobId } = event.data
    return step.run('analyze', async () => {
      const job = await store.get(jobId)
      if (!job) {
        logger.warn('import event for a job that no longer exists', { jobId })
        return { jobId, skipped: true, reason: 'NOT_FOUND' }
      }
      try {
        await pipeline.runAnalysis(job)
      } catch (err) {
        const lastError = { message: redact(err.message), code: err.code, recoverable: true, stage: 'import' }
        try {
          await withRetries(() => store.update(jobId, { status: 'failed', lastError }))
        } catch (recoveryErr) {
          // Same rule as publish below: never report a job left in "importing" as handled.
          // Throwing lets Inngest retry; if every retry fails, the onFailure handler (see
          // createInngestFunctions) marks the job failed.
          logger.error('import recovery update failed — job may be stuck in "importing"', {
            job: jobId,
            originalError: lastError.message,
            recoveryError: redact(recoveryErr.message),
          })
          throw recoveryErr
        }
      }
      return { jobId }
    })
  }
}

export function createPublishHandler({ pipeline, store, logger }) {
  return async function publishJobHandler({ event, step, attempt = 0 }) {
    const { jobId, user } = event.data
    return step.run('publish', async () => {
      const job = await store.get(jobId)
      if (!job) {
        logger.warn('publish event for a job that no longer exists', { jobId })
        return { jobId, skipped: true, reason: 'NOT_FOUND' }
      }
      // A retry of this same run (attempt > 0) that finds the job still "publishing": the earlier
      // attempt claimed it and died before recording an outcome (killed by a timeout, or its
      // recovery write failed). `singleton` means no other run for this job can be running, so
      // the claim is ours and stale. Record it as a retryable failure instead of skipping and
      // leaving the job stuck; a later "Retry publish" re-runs it safely (a document an earlier
      // attempt already created is adopted, never created twice — see pipeline.mjs).
      if (attempt > 0 && job.status === 'publishing') {
        await markStuckJobFailed({ store, logger, jobId, busyStatus: 'publishing', stage: 'unknown', code: 'INTERRUPTED', message: 'Publishing was interrupted before it finished. Click "Retry publish".' })
        return { jobId, skipped: true, reason: 'INTERRUPTED' }
      }
      const problem = pipeline.checkPublishable(job)
      if (problem) return { jobId, skipped: true, reason: problem.code }

      // Atomic, cross-instance claim (replaces the in-memory lock the local publish() uses —
      // see pipeline.mjs). If another instance already claimed this job, back off cleanly;
      // Inngest's own `singleton` config (see createInngestFunctions) should normally prevent
      // two runs for the same job from overlapping in the first place.
      const claimed = await store.claim(jobId, [job.status], { status: 'publishing', lastError: null })
      if (!claimed) return { jobId, skipped: true, reason: 'BUSY' }

      // Everything from here on must leave the job in a known, non-stuck state. resetStagesForPublish
      // is inside this try too (not just runPublish/confirmAlreadyPublished) — a transient Neon error
      // during the stage-reset writes must not leave the job stranded in "publishing" with no status
      // that any recovery path (retry, delete) will accept.
      try {
        await pipeline.resetStagesForPublish(jobId, claimed)
        if (claimed.sanityDocumentId) await pipeline.confirmAlreadyPublished(jobId, claimed)
        else await pipeline.runPublish(jobId, user)
      } catch (err) {
        const safeMessage = redact(err.message)
        logger.error('publish crashed', { job: jobId, error: safeMessage })
        const lastError = { message: safeMessage, code: err.code || 'CRASH', recoverable: true, stage: err.stage || 'unknown' }
        try {
          await withRetries(() => store.update(jobId, { status: 'failed', lastError }))
        } catch (recoveryErr) {
          // The recovery write itself failed (Neon unreachable) — never report this as handled.
          // The job stays stuck in "publishing" for now; throwing lets Inngest mark this run
          // failed (visible to retry/investigate) instead of silently swallowing the problem.
          logger.error('publish recovery update failed — job may be stuck in "publishing"', {
            job: jobId,
            originalError: safeMessage,
            recoveryError: redact(recoveryErr.message),
          })
          throw recoveryErr
        }
      }
      return { jobId }
    })
  }
}

/**
 * Runs once Inngest has given up on a run (every retry failed). Inngest passes the original
 * triggering event as `event.data.event`. Leaves the job "failed" (recoverable) if it is still
 * in the busy status the run put it in, so it never stays stuck there.
 */
export function createFailureHandler({ store, logger }, { busyStatus, stage }) {
  return async function onFailure({ event, error }) {
    const jobId = event?.data?.event?.data?.jobId
    if (!jobId) return
    try {
      await markStuckJobFailed({ store, logger, jobId, busyStatus, stage, code: 'CRASH', message: error?.message || 'The background job failed.' })
    } catch (err) {
      logger.error('onFailure could not mark the job failed — it may be stuck', { job: jobId, busyStatus, error: redact(err?.message) })
      throw err
    }
  }
}

export function createInngestFunctions(deps) {
  const importAndAnalyze = inngest.createFunction(
    {
      id: 'blog-import-analyze',
      triggers: [{ event: 'blog/import.requested' }],
      // One analysis run per job at a time; a duplicate event for the same job is skipped rather
      // than queued behind the first (it would just redo work that's already in flight).
      singleton: { key: 'event.data.jobId', mode: 'skip' },
      onFailure: createFailureHandler(deps, { busyStatus: 'importing', stage: 'import' }),
    },
    createImportHandler(deps),
  )
  const publishJob = inngest.createFunction(
    {
      id: 'blog-publish',
      triggers: [{ event: 'blog/publish.requested' }],
      singleton: { key: 'event.data.jobId', mode: 'skip' },
      onFailure: createFailureHandler(deps, { busyStatus: 'publishing', stage: 'unknown' }),
    },
    createPublishHandler(deps),
  )
  return [importAndAnalyze, publishJob]
}
