// scripts/audit-doc-access.mjs — environment guard and read-only behaviour. Never runs main(),
// never builds a real store or Google client, never touches a database.
import { describe, it, expect, vi } from 'vitest'
import { checkAuditEnvironment, runAudit, safeMessage, secretValues } from '../scripts/audit-doc-access.mjs'

const URL_ = 'postgresql://user:s3cret-pass@ep-example-123.neon.tech/db?sslmode=require'
const OK_ENV = { PUBLISHER_STORE: 'neon', DATABASE_URL: URL_, AUDIT_CONFIRM: 'yes' }

describe('checkAuditEnvironment — accepted', () => {
  it.each([
    ['postgresql:// URL', OK_ENV],
    ['postgres:// URL', { ...OK_ENV, DATABASE_URL: 'postgres://u:p@host/db' }],
    ['with VERCEL also set', { ...OK_ENV, VERCEL: '1' }],
  ])('%s', (_label, env) => {
    expect(checkAuditEnvironment(env)).toEqual({ ok: true })
  })
})

describe('checkAuditEnvironment — rejected', () => {
  it.each([
    ['PUBLISHER_STORE=json', { ...OK_ENV, PUBLISHER_STORE: 'json' }, /JSON store/],
    ['PUBLISHER_STORE=json even on Vercel', { ...OK_ENV, PUBLISHER_STORE: 'json', VERCEL: '1' }, /JSON store/],
    ['PUBLISHER_STORE unset', { DATABASE_URL: URL_, AUDIT_CONFIRM: 'yes' }, /exactly "neon"/],
    ['PUBLISHER_STORE unset, VERCEL=1 (implicit Neon)', { DATABASE_URL: URL_, AUDIT_CONFIRM: 'yes', VERCEL: '1' }, /exactly "neon"/],
    ['PUBLISHER_STORE empty', { ...OK_ENV, PUBLISHER_STORE: '' }, /exactly "neon"/],
    ['PUBLISHER_STORE=NEON (case)', { ...OK_ENV, PUBLISHER_STORE: 'NEON' }, /exactly "neon"/],
    ['PUBLISHER_STORE with whitespace', { ...OK_ENV, PUBLISHER_STORE: ' neon ' }, /exactly "neon"/],
    ['PUBLISHER_STORE=postgres', { ...OK_ENV, PUBLISHER_STORE: 'postgres' }, /exactly "neon"/],
    ['DATABASE_URL missing', { PUBLISHER_STORE: 'neon', AUDIT_CONFIRM: 'yes' }, /DATABASE_URL is not set/],
    ['DATABASE_URL empty', { ...OK_ENV, DATABASE_URL: '' }, /DATABASE_URL is not set/],
    ['DATABASE_URL whitespace', { ...OK_ENV, DATABASE_URL: '   ' }, /DATABASE_URL is not set/],
    ['DATABASE_URL is a file path', { ...OK_ENV, DATABASE_URL: './data/jobs.json' }, /not a valid PostgreSQL/],
    ['DATABASE_URL is a file: URL', { ...OK_ENV, DATABASE_URL: 'file:///data/jobs.json' }, /not a valid PostgreSQL/],
    ['DATABASE_URL is another scheme', { ...OK_ENV, DATABASE_URL: 'mysql://u:p@host/db' }, /not a valid PostgreSQL/],
    ['DATABASE_URL is a lookalike scheme', { ...OK_ENV, DATABASE_URL: 'postgresx://u:p@host/db' }, /not a valid PostgreSQL/],
    ['DATABASE_URL has no host (postgresql:///db)', { ...OK_ENV, DATABASE_URL: 'postgresql:///db' }, /not a valid PostgreSQL/],
    ['DATABASE_URL has no host (postgres://)', { ...OK_ENV, DATABASE_URL: 'postgres://' }, /not a valid PostgreSQL/],
    ['DATABASE_URL has credentials but no host', { ...OK_ENV, DATABASE_URL: 'postgres://user:pass@/db' }, /not a valid PostgreSQL/],
    ['DATABASE_URL is malformed (bad IPv6 host)', { ...OK_ENV, DATABASE_URL: 'postgresql://user:pass@[bad/db' }, /not a valid PostgreSQL/],
    ['DATABASE_URL is malformed (bad port)', { ...OK_ENV, DATABASE_URL: 'postgresql://user:pass@host:99999999/db' }, /not a valid PostgreSQL/],
    ['DATABASE_URL is only a scheme name', { ...OK_ENV, DATABASE_URL: 'postgresql:' }, /not a valid PostgreSQL/],
    ['AUDIT_CONFIRM missing', { PUBLISHER_STORE: 'neon', DATABASE_URL: URL_ }, /AUDIT_CONFIRM=yes/],
    ['AUDIT_CONFIRM not exactly yes', { ...OK_ENV, AUDIT_CONFIRM: 'true' }, /AUDIT_CONFIRM=yes/],
    ['empty environment', {}, /exactly "neon"/],
  ])('%s', (_label, env, reason) => {
    const result = checkAuditEnvironment(env)
    expect(result.ok).toBe(false)
    expect(result.reason).toMatch(reason)
  })

  it('never includes the database URL or its parts in a refusal reason', () => {
    for (const env of [
      { ...OK_ENV, AUDIT_CONFIRM: '' },
      { ...OK_ENV, PUBLISHER_STORE: 'json' },
      { ...OK_ENV, DATABASE_URL: 'mysql://user:s3cret-pass@ep-example-123.neon.tech/db' },
      { ...OK_ENV, DATABASE_URL: 'postgresql://user:s3cret-pass@[ep-example-123.neon.tech/db' },
    ]) {
      const { reason } = checkAuditEnvironment(env)
      expect(reason).not.toMatch(/s3cret-pass|ep-example-123|neon\.tech|postgres(ql)?:\/\//)
    }
  })
})

describe('safeMessage', () => {
  // Fabricated values shaped like the real ones — never real credentials.
  const ACCESS = 'ya29.a0AfB_byFAKEaccessTOKEN-1234567890_abcdef'
  const REFRESH = '1//09FAKErefreshTOKENabcdefghij-0123456789'
  const SECRET = 'GOCSPX-FAKEclientSECRET_0123456789'

  it('hides the whole database URL, host included', () => {
    const out = safeMessage(`connect failed: ${URL_} timed out`)
    expect(out).not.toMatch(/s3cret-pass|ep-example-123|neon\.tech/)
    expect(out).toContain('[database url]')
  })

  it('hides a postgres:// URL as well as postgresql://', () => {
    expect(safeMessage('at postgres://u:pw123@db.internal:5432/x')).not.toMatch(/pw123|db\.internal/)
  })

  it.each([
    ['bare access token', `token ${ACCESS} rejected`, ACCESS],
    ['Bearer header', `authorization: Bearer ${ACCESS}`, ACCESS],
    ['access_token in JSON', `{"access_token":"${ACCESS}","expires_in":3599}`, ACCESS],
    ['access_token in a form body', `access_token=${ACCESS}&x=1`, ACCESS],
    ['bare refresh token', `invalid refresh token ${REFRESH}`, REFRESH],
    ['refresh_token in a form body', `grant_type=refresh_token&refresh_token=${REFRESH}`, REFRESH],
    ['refresh_token in JSON', `{"refresh_token": "${REFRESH}"}`, REFRESH],
    ['bare client secret', `client ${SECRET} invalid`, SECRET],
    ['client_secret in a form body', `client_id=abc&client_secret=${SECRET}`, SECRET],
    ['client_secret in JSON', `{"client_secret":"${SECRET}"}`, SECRET],
  ])('redacts %s', (_label, text, secret) => {
    expect(safeMessage(text)).not.toContain(secret)
  })

  it('redacts exact secret values passed in, even in formats no pattern knows', () => {
    const out = safeMessage('odd format: <<my-db-pass-xyz>> and <<oddsecretvalue>>', ['my-db-pass-xyz', 'oddsecretvalue'])
    expect(out).not.toMatch(/my-db-pass-xyz|oddsecretvalue/)
  })

  it('keeps ordinary error codes readable', () => {
    expect(safeMessage('DOC_NOT_ACCESSIBLE')).toBe('DOC_NOT_ACCESSIBLE')
    expect(safeMessage('The publisher cannot open this document (HTTP 403).')).toBe('The publisher cannot open this document (HTTP 403).')
  })
})

describe('secretValues', () => {
  it('collects the database URL, its password (raw and decoded) and the OAuth secrets', () => {
    const values = secretValues({
      DATABASE_URL: 'postgresql://u:p%40ss-word@host/db',
      GOOGLE_OAUTH_CLIENT_SECRET: 'GOCSPX-x',
      GOOGLE_OAUTH_REFRESH_TOKEN: '1//y',
    })
    expect(values).toEqual(expect.arrayContaining(['postgresql://u:p%40ss-word@host/db', 'p%40ss-word', 'p@ss-word', 'GOCSPX-x', '1//y']))
  })

  it('does not throw on a missing or malformed DATABASE_URL', () => {
    expect(() => secretValues({})).not.toThrow()
    expect(() => secretValues({ DATABASE_URL: 'postgresql://u:p@[bad' })).not.toThrow()
  })
})

describe('runAudit — read-only', () => {
  // Any property other than the two allowed read methods throws, so a write would fail the test.
  function strict(name, allowed) {
    return new Proxy(allowed, {
      get(target, prop) {
        if (prop in target) return target[prop]
        if (prop === 'then') return undefined
        throw new Error(`audit touched ${name}.${String(prop)} — only read methods are allowed`)
      },
    })
  }

  it('only calls store.list() and docs.getDocument(), and reports OK/FAIL per job', async () => {
    const jobs = [
      { id: 'a', title: 'Visible', status: 'sanity_published', documentId: 'doc-a' },
      { id: 'b', title: 'Hidden', status: 'sanity_published', documentId: 'doc-b' },
      { id: 'c', title: 'No doc', status: 'failed' },
      { id: 'd', title: 'Deleted', status: 'deleted', documentId: 'doc-d' },
    ]
    const list = vi.fn(async () => jobs)
    const getDocument = vi.fn(async (id) => {
      if (id === 'doc-b') throw Object.assign(new Error('nope'), { code: 'DOC_NOT_ACCESSIBLE' })
      return { title: 'secret body text', body: { content: [{ text: 'BODY-CONTENT' }] } }
    })
    const lines = []
    const results = await runAudit({ store: strict('store', { list }), docs: strict('docs', { getDocument }), log: (l) => lines.push(l) })

    expect(list).toHaveBeenCalledTimes(1)
    expect(getDocument.mock.calls.map((c) => c[0])).toEqual(['doc-a', 'doc-b'])
    expect(results.map((r) => [r.id, r.accessible])).toEqual([['a', true], ['b', false]])
    const output = lines.join('\n')
    expect(output).toMatch(/OK {3}a/)
    expect(output).toMatch(/FAIL b .*DOC_NOT_ACCESSIBLE/)
    expect(output).not.toMatch(/BODY-CONTENT|secret body text/) // document contents never printed
  })

  it('hides a database URL that appears in a per-job error', async () => {
    const lines = []
    await runAudit({
      store: { list: async () => [{ id: 'a', status: 'x', documentId: 'd' }] },
      docs: { getDocument: async () => { throw new Error(`failed via ${URL_}`) } },
      log: (l) => lines.push(l),
    })
    expect(lines.join('\n')).not.toMatch(/s3cret-pass|ep-example-123/)
  })

  it('hides OAuth tokens and secrets that appear in a per-job error, and still prints job id and title', async () => {
    const lines = []
    await runAudit({
      store: { list: async () => [{ id: 'job-1', title: 'My Post', status: 'sanity_published', documentId: 'd' }] },
      docs: {
        getDocument: async () => {
          throw new Error('refresh_token=1//09FAKErefreshTOKENabcdefghij-0123456789 client_secret=GOCSPX-FAKEclientSECRET_0123 Bearer ya29.FAKEaccess')
        },
      },
      log: (l) => lines.push(l),
      secrets: ['configured-literal-secret'],
    })
    const output = lines.join('\n')
    expect(output).not.toMatch(/FAKErefreshTOKEN|FAKEclientSECRET|ya29\.FAKEaccess/)
    expect(output).toMatch(/FAIL job-1 .*My Post/)
  })

  it('redacts an OAuth token in a job title and a database URL in a job id, keeping the rest readable', async () => {
    const lines = []
    const results = await runAudit({
      store: {
        list: async () => [
          { id: 'job-ok', title: 'Leaky ya29.FAKEtitleACCESStoken_123 post', status: 'sanity_published', documentId: 'd1' },
          { id: `job-${URL_}`, title: 'Normal title', status: 'sanity_published', documentId: 'd2' },
        ],
      },
      docs: { getDocument: async () => ({}) },
      log: (l) => lines.push(l),
    })
    const output = lines.join('\n')
    expect(output).not.toMatch(/FAKEtitleACCESStoken|s3cret-pass|ep-example-123|neon\.tech/)
    expect(results.map((r) => [r.id, r.title])).toEqual([
      ['job-ok', 'Leaky [redacted] post'],
      ['job-[database url]', 'Normal title'],
    ])
  })

  it('redacts configured secret values in job metadata, including status', async () => {
    const lines = []
    await runAudit({
      store: { list: async () => [{ id: 'id-literalsecret', title: 'literalsecret here', status: 'literalsecret', documentId: 'd' }] },
      docs: { getDocument: async () => ({}) },
      log: (l) => lines.push(l),
      secrets: ['literalsecret'],
    })
    expect(lines.join('\n')).not.toContain('literalsecret')
  })

  it('leaves ordinary ids, titles and statuses unchanged', async () => {
    const results = await runAudit({
      store: { list: async () => [{ id: '93432975-6587-419d-b913-5661809927c1', title: 'How AI Helps Dental Billing: A 2026 Guide', status: 'sanity_published', documentId: 'd' }] },
      docs: { getDocument: async () => ({}) },
      log: () => {},
    })
    expect(results[0]).toMatchObject({ id: '93432975-6587-419d-b913-5661809927c1', title: 'How AI Helps Dental Billing: A 2026 Guide', status: 'sanity_published' })
  })
})
