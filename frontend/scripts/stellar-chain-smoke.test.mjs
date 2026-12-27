import { describe, expect, it } from 'vitest'
import { assertChainSmokeEvidence } from './stellar-chain-smoke.mjs'

describe('stellar-chain-smoke evidence guard', () => {
  it('rejects an empty event window instead of printing OK', () => {
    expect(() => assertChainSmokeEvidence({ events: [], deltas: [] })).toThrow(
      /no recent Soroban events/
    )
  })

  it('rejects decoded events with no graph delta', () => {
    expect(() =>
      assertChainSmokeEvidence({ events: [{ type: 'other' }], deltas: [{}] })
    ).toThrow(/no graph node or edge delta/)
  })

  it('accepts a real event that maps to a graph delta', () => {
    expect(() =>
      assertChainSmokeEvidence({
        events: [{ type: 'vault_deposit' }],
        deltas: [{ edge: { source: 'G', target: 'C', kind: 'deposit' } }],
      })
    ).not.toThrow()
  })
})
