/** JSON-lines logger. Every message passes through redact() so tokens and keys never reach disk. */
import fs from 'node:fs'
import path from 'node:path'
import { redact } from './misc.mjs'

// Keeps the log bounded on a long-lived persistent disk: past this size publisher.log is
// renamed to publisher.log.1 (replacing the previous one) and a new file starts.
const MAX_LOG_BYTES = 5 * 1024 * 1024

function rotateIfLarge(file) {
  try {
    if (fs.statSync(file).size > MAX_LOG_BYTES) fs.renameSync(file, `${file}.1`)
  } catch {
    // missing file or rename race: nothing to rotate
  }
}

export function createLogger(dataDir) {
  let file = null
  let lines = 0
  if (dataDir) {
    fs.mkdirSync(dataDir, { recursive: true })
    file = path.join(dataDir, 'publisher.log')
    rotateIfLarge(file)
  }
  const write = (level, msg, meta) => {
    const line = redact(JSON.stringify({ t: new Date().toISOString(), level, msg, ...(meta || {}) }))
    if (file && ++lines % 500 === 0) rotateIfLarge(file)
    if (file) fs.appendFile(file, line + '\n', () => {})
    if (level === 'error') console.error(line)
    else if (process.env.PUBLISHER_QUIET !== 'true') console.log(line)
  }
  return {
    info: (msg, meta) => write('info', msg, meta),
    warn: (msg, meta) => write('warn', msg, meta),
    error: (msg, meta) => write('error', msg, meta),
  }
}

export const silentLogger = { info() {}, warn() {}, error() {} }
