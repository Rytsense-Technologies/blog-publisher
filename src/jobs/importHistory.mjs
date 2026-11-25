/**
 * One-time history migration (e.g. local data/jobs.json → the server's persistent disk).
 *
 * At startup, every *.json file in <dataDir>/import/ is merged into the history with
 * store.importHistory() (existing entries are never overwritten), the merged history is written
 * to disk, and only then is the file renamed to *.imported-<timestamp> so it is not merged again.
 * A crash before the rename just means the same file is merged again on the next start, which
 * changes nothing (the merge is idempotent). A file that cannot be read is renamed to
 * *.failed-<timestamp> and reported in the log; the server still starts.
 *
 * Runs before the HTTP server listens, so the publisher is the only writer of jobs.json.
 */
import fs from 'node:fs'
import path from 'node:path'

export async function importPendingHistory(store, dataDir, logger) {
  const dir = path.join(dataDir, 'import')
  if (!fs.existsSync(dir)) return []
  const results = []
  for (const name of fs.readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.json')).sort()) {
    const file = path.join(dir, name)
    const stamp = () => new Date().toISOString().replace(/[:.]/g, '-')
    let result
    try {
      result = await store.importHistory(JSON.parse(fs.readFileSync(file, 'utf8')))
    } catch (err) {
      fs.renameSync(file, `${file}.failed-${stamp()}`)
      logger.error('history import failed', { file: name, error: String(err?.message || err) })
      results.push({ file: name, error: String(err?.message || err) })
      continue
    }
    await store.flush() // merged history is on disk before the source file is marked done
    fs.renameSync(file, `${file}.imported-${stamp()}`)
    logger.info('history imported', { file: name, ...result })
    results.push({ file: name, ...result })
  }
  return results
}
