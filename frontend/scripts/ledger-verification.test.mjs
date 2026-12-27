import { describe, expect, test } from 'vitest'
import { ledgerResolutionFailed } from './ledger-verification.mjs'

describe('ledgerResolutionFailed', () => {
  test('fails a pinned target that could not be resolved', () => {
    expect(ledgerResolutionFailed({ pinned: 42 }, { ledger: null })).toBe(true)
    expect(ledgerResolutionFailed({ pinned: 42 }, { ledger: 41 })).toBe(true)
    expect(ledgerResolutionFailed({ pinned: 42 }, { ledger: 42 })).toBe(false)
  })

  test('does not fail an intentionally unpinned target', () => {
    expect(ledgerResolutionFailed({ pinned: null }, { ledger: null })).toBe(false)
  })
})
