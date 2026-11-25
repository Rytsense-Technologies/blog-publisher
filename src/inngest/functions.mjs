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
        await store.update(jobId, { status: 'failed', lastError: { message: err.message, code: err.code, recoverable: true, stage: 'import' } })
      }
      return { jobId }
    })
  }
}

export function createPublishHandler({ pipeline, store, logger }) {
  return async function publishJobHandler({ event, step }) {
    const { jobId, user } = event.data
    return step.run('publish', async () => {
      const job = await store.get(jobId)
      if (!job) {
        logger.warn('publish event for a job that no longer exists', { jobId })
        return { jobId, skipped: true, reason: 'NOT_FOUND' }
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

export function createInngestFunctions(deps) {
  const importAndAnalyze = inngest.createFunction(
    {
      id: 'blog-import-analyze',
      triggers: [{ event: 'blog/import.requested' }],
      // One analysis run per job at a time; a duplicate event for the same job is skipped rather
      // than queued behind the first (it would just redo work that's already in flight).
      singleton: { key: 'event.data.jobId', mode: 'skip' },
    },
    createImportHandler(deps),
  )
  const publishJob = inngest.createFunction(
    {
      id: 'blog-publish',
      triggers: [{ event: 'blog/publish.requested' }],
      singleton: { key: 'event.data.jobId', mode: 'skip' },
    },
    createPublishHandler(deps),
  )
  return [importAndAnalyze, publishJob]
}
