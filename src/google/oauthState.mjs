/**
 * CSRF protection for the one-time OAuth setup flow (scripts/google-oauth-setup.mjs). The
 * authorization URL carries a random `state`; the local callback must present that exact value
 * back before its `code` is trusted — otherwise a page open in the same browser during the
 * brief listening window could redirect the loopback server to an attacker's own authorization
 * code (RFC 6749 §10.12).
 */
import crypto from 'node:crypto'

export function generateState() {
  return crypto.randomBytes(32).toString('hex')
}

/** Constant-time comparison — a plain `===` would leak the expected state through timing. */
export function validateState(received, expected) {
  if (typeof received !== 'string' || typeof expected !== 'string' || received.length === 0) return false
  const a = Buffer.from(received)
  const b = Buffer.from(expected)
  // timingSafeEqual throws on a length mismatch rather than returning false — a state is a
  // fixed-length random token, so this length check itself leaks nothing worth exploiting.
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}
