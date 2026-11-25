/**
 * Whether document import/analysis and publishing should be dispatched as durable Inngest events
 * instead of running inline. Local dev (no INNGEST_EVENT_KEY configured) keeps running the
 * pipeline directly — unchanged behaviour, same as before Inngest existed.
 */
export function useInngest(env = process.env) {
  return Boolean(env.INNGEST_EVENT_KEY)
}
