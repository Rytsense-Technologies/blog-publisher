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

export function normalizeLabel(text) {
  return String(text || '').trim().toLowerCase().replace(/\s+/g, ' ').replace(/[:：]\s*$/, '')
}
