import { describe, it, expect } from 'vitest'
import { REQUIRED_FACTS, MAX_FACT_AGE_MS, evaluate } from '../eligibilityGate.js'
import { resolve } from '../vaultFacts.js'
import { CAPTURED_AT } from '../vaultFactsSnapshot.js'
import { computeBasket } from '../basketFilter.js'
import { buildEligibilityReview } from '../eligibilityReview.js'
import {
  diagnoseEligibilityVerdict,
  describeEligibilityReasons,
  eligibilityRejectionMessage,
  expiredPoolSafetyMessage,
} from '../factExpiry.js'

const FRESH = CAPTURED_AT + 1000
const EXPIRED = CAPTURED_AT + MAX_FACT_AGE_MS + 1
const EXPIRED_MESSAGE =
  'Pool safety data has expired since 2026-10-01. New deposits are on hold, and retrying will not help until the pool safety data is refreshed.'
const INTERNAL_FIELDS = /annualizedDistributed|protocolRevenue|collateralLiquidityDepthUsd/
const snapshotFacts = () => resolve('blend-usdc').facts
const measuredExpiredNames = [
  'annualizedDistributed',
  'protocolRevenue',
  'tvl',
  'collateralLiquidityDepthUsd',
]

describe('expiredPoolSafetyMessage', () => {
  it('states the earliest expiry date, paused deposits, and that retrying will not help', () => {
    const message = expiredPoolSafetyMessage([
      { name: 'tvl', expiresAt: CAPTURED_AT + MAX_FACT_AGE_MS + 5 * 86_400_000 },
      { name: 'protocolRevenue', expiresAt: CAPTURED_AT + MAX_FACT_AGE_MS },
    ])
    expect(message).toBe(EXPIRED_MESSAGE)
    for (const name of REQUIRED_FACTS) expect(message).not.toContain(name)
    expect(message).not.toMatch(INTERNAL_FIELDS)
  })
})

describe('diagnoseEligibilityVerdict / describeEligibilityReasons', () => {
  it('reports all expired required facts with a plain-English user reason and internal details', () => {
    const verdict = evaluate(resolve('blend-usdc'), EXPIRED)
    expect(verdict.eligible).toBe(false)
    expect(verdict.reasons).toContain('Required data is missing or outdated.')

    const diagnosis = diagnoseEligibilityVerdict(verdict, EXPIRED)
    expect(diagnosis.reasons).toEqual([EXPIRED_MESSAGE])
    expect(diagnosis.expiredFacts.map((entry) => entry.name).sort()).toEqual(
      [...measuredExpiredNames].sort()
    )
    for (const entry of diagnosis.expiredFacts) {
      expect(entry.expiresAt).toBe(CAPTURED_AT + MAX_FACT_AGE_MS)
    }
    expect(describeEligibilityReasons(verdict, EXPIRED)).toEqual([EXPIRED_MESSAGE])
    expect(describeEligibilityReasons(verdict, EXPIRED).join(' ')).not.toMatch(INTERNAL_FIELDS)
  })

  it('uses the earliest date when expired facts have different expiry dates', () => {
    const tenDaysEarlier = CAPTURED_AT - 10 * 86_400_000
    const facts = {
      ...snapshotFacts(),
      tvl: { ...snapshotFacts().tvl, asOf: tenDaysEarlier },
    }
    const verdict = evaluate({ protocol: 'blend-usdc', facts }, EXPIRED)
    expect(describeEligibilityReasons(verdict, EXPIRED)).toEqual([
      'Pool safety data has expired since 2026-09-21. New deposits are on hold, and retrying will not help until the pool safety data is refreshed.',
    ])
  })

  it('reports missing facts as missing in plain English, never expired', () => {
    const facts = {
      ...snapshotFacts(),
      protocolRevenue: { value: null, source: 'snapshot', asOf: FRESH },
    }
    const verdict = evaluate({ protocol: 'blend-usdc', facts }, FRESH)
    expect(verdict.eligible).toBe(false)
    const reasons = describeEligibilityReasons(verdict, FRESH)
    expect(reasons).toEqual([
      'Required pool safety data is missing.',
      'Yield and revenue could not be verified.',
    ])
    expect(reasons.join(' ')).not.toMatch(/expired/i)
    expect(reasons.join(' ')).not.toMatch(INTERNAL_FIELDS)
  })

  it('passes non-staleness rejection reasons through without calling them expired', () => {
    const verdict = evaluate(
      {
        protocol: 'blend-usdc',
        facts: {
          ...snapshotFacts(),
          poolClass: { value: 'community', source: 'snapshot', asOf: CAPTURED_AT },
        },
      },
      FRESH
    )
    expect(verdict.eligible).toBe(false)
    const reasons = describeEligibilityReasons(verdict, FRESH).join(' ')
    expect(reasons).toContain('The pool is community managed.')
    expect(reasons).not.toMatch(/expired/i)
  })

  it('keeps other real reasons alongside the expired-facts message without field names', () => {
    const verdict = evaluate(
      {
        protocol: 'blend-usdc',
        facts: {
          ...snapshotFacts(),
          poolClass: { value: 'community', source: 'snapshot', asOf: CAPTURED_AT },
        },
      },
      EXPIRED
    )
    const reasons = describeEligibilityReasons(verdict, EXPIRED).join(' ')
    expect(reasons).toContain(EXPIRED_MESSAGE)
    expect(reasons).toContain('The pool is community managed.')
    expect(reasons).not.toMatch(INTERNAL_FIELDS)
  })
})

describe('rejection data model', () => {
  it('all-rejected stale Blend exposes the exact user message and not an amount mismatch', () => {
    const basket = computeBasket(
      [{ allocation: 1, vault: { protocol: 'blend-usdc', chain: 'stellar', addr: 'CVAULT' } }],
      EXPIRED
    )
    expect(basket.allFailed).toBe(true)
    const review = buildEligibilityReview({
      survivors: basket.survivors,
      dropped: basket.dropped,
      nowMs: EXPIRED,
    })
    expect(review).toHaveLength(1)
    expect(review[0].eligible).toBe(false)
    expect(review[0].reasons).toEqual([EXPIRED_MESSAGE])
    expect(review[0].expiredFacts.map((entry) => entry.name).sort()).toEqual(
      [...measuredExpiredNames].sort()
    )
    const message = eligibilityRejectionMessage(review)
    expect(message).toBe(EXPIRED_MESSAGE)
    expect(message).not.toMatch(INTERNAL_FIELDS)
    expect(message).not.toMatch(/did not match the amount/i)
  })

  it('unsupported venue stays an unsupported-venue reason, never expired', () => {
    const basket = computeBasket(
      [{ allocation: 1, vault: { protocol: 'not-a-venue', chain: 'stellar' } }],
      FRESH
    )
    const review = buildEligibilityReview({
      survivors: basket.survivors,
      dropped: basket.dropped,
      nowMs: FRESH,
    })
    const message = eligibilityRejectionMessage(review)
    expect(message).toContain('no eligibility facts for protocol: not-a-venue')
    expect(message).not.toMatch(/expired/i)
  })

  it('missing facts through the review model stay missing, never expired', () => {
    const facts = {
      ...snapshotFacts(),
      protocolRevenue: { value: null, source: 'snapshot', asOf: FRESH },
    }
    const verdict = evaluate({ protocol: 'blend-usdc', facts }, FRESH)
    const review = buildEligibilityReview({
      survivors: [],
      dropped: [{ agent: { vault: { protocol: 'blend-usdc', chain: 'stellar' } }, verdict }],
      nowMs: FRESH,
    })
    const message = eligibilityRejectionMessage(review)
    expect(message).toBe(
      'No destination passed the safety check. Required pool safety data is missing. Yield and revenue could not be verified.'
    )
    expect(message).not.toMatch(/expired/i)
    expect(message).not.toContain('protocolRevenue')
  })

  it('keeps non-staleness reasons alongside the expired message without field names', () => {
    const facts = {
      ...snapshotFacts(),
      poolClass: { value: 'community', source: 'snapshot', asOf: CAPTURED_AT },
    }
    const verdict = evaluate({ protocol: 'blend-usdc', facts }, EXPIRED)
    const review = buildEligibilityReview({
      survivors: [],
      dropped: [{ agent: { vault: { protocol: 'blend-usdc', chain: 'stellar' } }, verdict }],
      nowMs: EXPIRED,
    })
    const message = eligibilityRejectionMessage(review)
    expect(message).toBe(`${EXPIRED_MESSAGE} The pool is community managed.`)
    expect(message).toContain(EXPIRED_MESSAGE)
    expect(message).toContain('The pool is community managed.')
    expect(message).not.toMatch(INTERNAL_FIELDS)
  })

  it('deduplicates the expired message and other reasons across rejected candidates', () => {
    const candidate = {
      reasons: [EXPIRED_MESSAGE, 'The pool is community managed.'],
      expiredFacts: [{ name: 'tvl', expiresAt: CAPTURED_AT + MAX_FACT_AGE_MS }],
    }
    const message = eligibilityRejectionMessage([candidate, candidate])
    expect(message).toBe(`${EXPIRED_MESSAGE} The pool is community managed.`)
    expect(message.match(/Pool safety data has expired/g)).toHaveLength(1)
    expect(message.match(/The pool is community managed\./g)).toHaveLength(1)
    expect(message).not.toMatch(INTERNAL_FIELDS)
  })

  it('deduplicates reasons when multiple destinations were rejected for the same non-expired reason', () => {
    const message = eligibilityRejectionMessage([
      { reasons: ['The pool is community managed.'] },
      { reasons: ['The pool is community managed.'] },
    ])
    expect(message).toBe('No destination passed the safety check. The pool is community managed.')
  })
})
