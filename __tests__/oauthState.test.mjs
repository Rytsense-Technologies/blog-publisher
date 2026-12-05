// src/google/oauthState.mjs — CSRF state for the one-time OAuth setup flow.
import { describe, it, expect } from 'vitest'
import { generateState, validateState } from '../src/google/oauthState.mjs'

describe('generateState', () => {
  it('produces a 64-character hex string (32 random bytes)', () => {
    const s = generateState()
    expect(s).toMatch(/^[0-9a-f]{64}$/)
  })
  it('produces a different value on every call', () => {
    expect(generateState()).not.toBe(generateState())
  })
})

describe('validateState', () => {
  it('accepts the exact matching state', () => {
    const s = generateState()
    expect(validateState(s, s)).toBe(true)
  })
  it('rejects a different (same-length) state', () => {
    const a = generateState()
    const b = generateState()
    expect(validateState(a, b)).toBe(false)
  })
  it('rejects a different-length state without throwing', () => {
    expect(() => validateState('short', generateState())).not.toThrow()
    expect(validateState('short', generateState())).toBe(false)
  })
  it('rejects a missing state (null/undefined/empty)', () => {
    const expected = generateState()
    expect(validateState(null, expected)).toBe(false)
    expect(validateState(undefined, expected)).toBe(false)
    expect(validateState('', expected)).toBe(false)
  })
  it('rejects a non-string received value without throwing', () => {
    const expected = generateState()
    expect(() => validateState(12345, expected)).not.toThrow()
    expect(validateState(12345, expected)).toBe(false)
  })
})
