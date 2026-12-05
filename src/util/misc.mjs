import crypto from 'node:crypto'

/** Portable Text `_key`: 12 hex chars, unique within a document. */
export function newKey() {
  return crypto.randomBytes(6).toString('hex')
}

export function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex')
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** Error that is safe to show to dashboard users (no secrets, no stack). */
export class PublisherError extends Error {
  constructor(message, { code = 'ERROR', status = 400, recoverable = false, details } = {}) {
    super(message)
    this.code = code
    this.status = status
    this.recoverable = recoverable
    this.details = details
  }
}

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bsk[A-Za-z0-9]{20,}\b/g, // Sanity tokens
  /(Bearer\s+)[A-Za-z0-9._-]+/gi,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /(access_token=)[^&\s]+/g,
  /(postgres(?:ql)?:\/\/)[^@\s]+(?=@)/gi, // DATABASE_URL — keeps the scheme/host visible, drops user:password
  /\b1\/\/[A-Za-z0-9_-]{15,}/g, // Google OAuth refresh tokens (GOOGLE_OAUTH_REFRESH_TOKEN)
  /\bGOCSPX-[A-Za-z0-9_-]{10,}/g, // Google OAuth client secrets (GOOGLE_OAUTH_CLIENT_SECRET)
]

/** Removes anything that looks like a credential from text before it is logged or returned. */
export function redact(text) {
  let out = String(text ?? '')
  for (const re of SECRET_PATTERNS) out = out.replace(re, (m, p1) => (typeof p1 === 'string' && m.startsWith(p1) ? `${p1}[redacted]` : '[redacted]'))
  return out
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Retries an async operation a few times with a short backoff, then re-throws the last error.
 * For recovery writes after a crash (marking a job "failed" so it doesn't get stuck) — a
 * transient database blip shouldn't cost a job its only chance to be marked recoverable.
 */
export async function withRetries(fn, { attempts = 3, delayMs = 50 } = {}) {
  let lastErr
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn()
    } catch (err) {
      lastErr = err
      if (i < attempts - 1) await sleep(delayMs * (i + 1))
    }
  }
  throw lastErr
}

export function normalizeLabel(text) {
  return String(text || '').trim().toLowerCase().replace(/\s+/g, ' ').replace(/[:：]\s*$/, '')
}
