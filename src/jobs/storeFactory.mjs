/**
 * Picks the job store implementation: the local JSON file store (default everywhere, including
 * Render) or the Neon-backed store (used on Vercel, or locally when explicitly opted into with
 * PUBLISHER_STORE=neon). Both stores implement the exact same async interface
 * (create/get/update/stage/claim/remove/importHistory/list/flush), so nothing else in the app
 * needs to know which one is active.
 */
import { createJobStore } from './store.mjs'
import { createNeonJobStore } from './neonStore.mjs'
import { createNeonClient } from '../db/client.mjs'

/** True when the store should be Neon: explicitly selected, or running as a Vercel function. */
export function useNeonStore(env = process.env) {
  if (env.PUBLISHER_STORE === 'json') return false
  if (env.PUBLISHER_STORE === 'neon') return true
  return Boolean(env.VERCEL)
}

export function createStore(config, env = process.env) {
  if (useNeonStore(env)) {
    return createNeonJobStore(createNeonClient(env.DATABASE_URL))
  }
  return createJobStore(config.dataDir)
}
