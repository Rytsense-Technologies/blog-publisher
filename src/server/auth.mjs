/**
 * Dashboard sign-in. Accounts come from PUBLISHER_ACCOUNTS:
 *   name:scrypt$<salt>$<hash>;other:scrypt$<salt>$<hash>
 * (generate entries with `npm run publisher:hash-password`). Sessions are
 * HMAC-signed, HttpOnly, SameSite=Strict cookies — no server-side session store.
 */
import crypto from 'node:crypto'

const COOKIE = 'bp_session'
const TTL_MS = 12 * 60 * 60 * 1000

export function hashPassword(password, salt = crypto.randomBytes(16)) {
  const hash = crypto.scryptSync(String(password), salt, 32)
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`
}

export function verifyPassword(password, stored) {
  const [scheme, saltB64, hashB64] = String(stored || '').split('$')
  if (scheme !== 'scrypt' || !saltB64 || !hashB64) return false
  const expected = Buffer.from(hashB64, 'base64')
  const actual = crypto.scryptSync(String(password), Buffer.from(saltB64, 'base64'), expected.length)
  return crypto.timingSafeEqual(actual, expected)
}

export function parseAccounts(spec) {
  const accounts = new Map()
  for (const entry of String(spec || '').split(';')) {
    const idx = entry.indexOf(':')
    if (idx < 1) continue
    accounts.set(entry.slice(0, idx).trim().toLowerCase(), entry.slice(idx + 1).trim())
  }
  return accounts
}

const sign = (payload, secret) => crypto.createHmac('sha256', secret).update(payload).digest('base64url')

export function createAuth({ accounts: spec, sessionSecret, secureCookies }) {
  const accounts = parseAccounts(spec)
  const enabled = Boolean(sessionSecret && sessionSecret.length >= 32 && accounts.size)
  const dummy = hashPassword('dummy-password')

  return {
    enabled,
    login(name, password) {
      if (!enabled) return null
      const user = String(name || '').trim().toLowerCase()
      const stored = accounts.get(user)
      // Always run scrypt so response time does not reveal which names exist.
      const ok = verifyPassword(password, stored || dummy) && Boolean(stored)
      return ok ? user : null
    },
    sessionCookie(user) {
      const payload = Buffer.from(JSON.stringify({ u: user, exp: Date.now() + TTL_MS })).toString('base64url')
      const value = `${payload}.${sign(payload, sessionSecret)}`
      return `${COOKIE}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${TTL_MS / 1000}${secureCookies ? '; Secure' : ''}`
    },
    clearCookie() {
      return `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureCookies ? '; Secure' : ''}`
    },
    userFromRequest(req) {
      if (!enabled) return null
      const raw = (req.headers.cookie || '').split(';').map((c) => c.trim()).find((c) => c.startsWith(`${COOKIE}=`))
      if (!raw) return null
      const [payload, sig] = raw.slice(COOKIE.length + 1).split('.')
      if (!payload || !sig) return null
      const expected = sign(payload, sessionSecret)
      if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null
      try {
        const { u, exp } = JSON.parse(Buffer.from(payload, 'base64url').toString())
        if (!u || Date.now() > exp || !accounts.has(u)) return null
        return u
      } catch {
        return null
      }
    },
  }
}
