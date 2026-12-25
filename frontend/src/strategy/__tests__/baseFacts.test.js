import { describe, it, expect } from 'vitest'
import { resolve } from '../vaultFacts.js'
import { evaluate, MAX_FACT_AGE_MS } from '../eligibilityGate.js'
import { CAPTURED_AT } from '../vaultFactsSnapshot.js'

const BASE_SLUGS = ['aave-v3-base', 'morpho-blue-base', 'moonwell-base']
const BASE_FACTS_NOW = CAPTURED_AT + 1000

describe('base pool facts', () => {
  for (const slug of BASE_SLUGS) {
    it(`${slug} resolves with all required facts and passes the gate deterministically`, () => {
      const input = resolve(slug)
      expect(input).toBeTruthy()
      expect(input.protocol).toBe(slug)
      const verdict = evaluate(input, BASE_FACTS_NOW)
      expect(verdict.eligible).toBe(true)
      expect(verdict.reasons).toBeDefined()
    })
  }

  it('rejects base pool facts once the measured-fact window lapses', () => {
    for (const slug of BASE_SLUGS) {
      const verdict = evaluate(resolve(slug), CAPTURED_AT + MAX_FACT_AGE_MS + 1)
      expect(verdict.eligible).toBe(false)
      expect(verdict.reasons).toContain('Required data is missing or outdated.')
    }
  })
})
