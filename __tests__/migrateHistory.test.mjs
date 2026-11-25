import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { migrateHistory } from '../scripts/migrate-history.mjs'
import { createFakeSql } from './fixtures/fakeSql.mjs'

const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const job = (id, createdAt = '2026-11-20T10:00:00.000Z') => ({ id, createdAt, updatedAt: createdAt, status: 'sanity_published', title: id })

function writeHistoryFile(data) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-migrate-'))
  const file = path.join(dir, 'jobs.json')
  fs.writeFileSync(file, JSON.stringify(data))
  return file
}

describe('scripts/migrate-history.mjs', () => {
  it('imports a jobs.json once, recording counts and a checksum in publisher_migrations', async () => {
    const sql = createFakeSql()
    const file = writeHistoryFile({ jobs: { [U(1)]: job(U(1)), [U(2)]: job(U(2)) }, removedJobs: [{ id: U(9), removedAt: '2026-11-19T00:00:00.000Z' }] })
    const log = []
    const result = await migrateHistory({ sql, filePath: file, log: (m) => log.push(m) })
    expect(result).toMatchObject({ imported: true, added: 2, skipped: 0 })
    expect(sql._jobs.size).toBe(2)
    expect(sql._migrations.get('jobs.json')).toBeTruthy()
    expect(log.join('\n')).toMatch(/added=2 skipped=0/)
  })

  it('running it again with the same file is a no-op (idempotent) and never re-touches the database', async () => {
    const sql = createFakeSql()
    const file = writeHistoryFile({ jobs: { [U(1)]: job(U(1)) } })
    await migrateHistory({ sql, filePath: file })
    const callsAfterFirst = sql._calls.length

    const log = []
    const result = await migrateHistory({ sql, filePath: file, log: (m) => log.push(m) })
    expect(result.imported).toBe(false)
    expect(log.join('\n')).toMatch(/Nothing to do \(idempotent\)/)
    // Only the one lookup query ran — no import/insert queries this time.
    expect(sql._calls.length).toBe(callsAfterFirst + 1)
  })

  it('never overwrites an existing job and never resurrects a removed one, even across repeated runs', async () => {
    const sql = createFakeSql()
    // Seed the "database" directly via the same store the migration uses, simulating jobs that
    // already exist in Neon before the migration file is ever applied.
    const { createNeonJobStore } = await import('../src/jobs/neonStore.mjs')
    const neonStore = createNeonJobStore(sql)
    const alreadyThere = await neonStore.create({ title: 'already in Neon' })
    const deletedOne = await neonStore.create({ title: 'will be deleted' })
    await neonStore.remove(deletedOne.id, { removedBy: 'ram' })

    const file = writeHistoryFile({
      jobs: {
        [alreadyThere.id]: { ...job(alreadyThere.id), title: 'IMPORTED COPY — should be ignored' },
        [deletedOne.id]: { ...job(deletedOne.id), title: 'RESURRECTED COPY — should be ignored' },
        [U(5)]: job(U(5)),
      },
    })
    const result = await migrateHistory({ sql, filePath: file, log: () => {} })
    expect(result).toMatchObject({ added: 1, skipped: 2 })
    expect((await neonStore.get(alreadyThere.id)).title).toBe('already in Neon')
    expect(await neonStore.get(deletedOne.id)).toBeNull()
    expect((await neonStore.get(U(5))).title).toBe(U(5))
  })

  it('throws (never partially succeeds silently) on a missing file', async () => {
    const sql = createFakeSql()
    await expect(migrateHistory({ sql, filePath: '/no/such/file.json', log: () => {} })).rejects.toThrow(/not found/i)
  })

  it('throws on invalid JSON without writing a migration record', async () => {
    const sql = createFakeSql()
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-migrate-bad-'))
    const file = path.join(dir, 'jobs.json')
    fs.writeFileSync(file, '{not json')
    await expect(migrateHistory({ sql, filePath: file, log: () => {} })).rejects.toThrow(/not valid json/i)
    expect(sql._migrations.size).toBe(0)
  })

  it('never logs job content — only counts and the checksum', async () => {
    const sql = createFakeSql()
    const file = writeHistoryFile({ jobs: { [U(1)]: { ...job(U(1)), docUrl: 'https://docs.google.com/document/d/SECRET-DOC-ID/edit', createdBy: 'someone@example.com' } } })
    const log = []
    await migrateHistory({ sql, filePath: file, log: (m) => log.push(m) })
    const text = log.join('\n')
    expect(text).not.toMatch(/SECRET-DOC-ID|someone@example\.com/)
  })
})
