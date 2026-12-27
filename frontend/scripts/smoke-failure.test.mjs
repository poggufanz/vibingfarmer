import { describe, expect, test } from 'vitest'
import { isExpectedOnChainRejection } from './smoke-failure.mjs'

describe('isExpectedOnChainRejection', () => {
  test('accepts contract and simulation rejection errors', () => {
    expect(isExpectedOnChainRejection(new Error('HostError: Error(Contract, #5)'))).toBe(true)
    expect(isExpectedOnChainRejection(new Error('simulation rejected: unauthorized'))).toBe(true)
    expect(isExpectedOnChainRejection(new Error('__check_auth rejected the signature'))).toBe(true)
  })

  test('rejects local programming errors and relay transport failures', () => {
    expect(isExpectedOnChainRejection(new TypeError('Cannot read properties of undefined'))).toBe(false)
    expect(isExpectedOnChainRejection(new ReferenceError('x is not defined'))).toBe(false)
    expect(isExpectedOnChainRejection(new Error('fetch failed'))).toBe(false)
    const relayRejected = Object.assign(new Error('The Stellar relay refused this transaction'), { name: 'RelayRejectedError' })
    expect(isExpectedOnChainRejection(relayRejected)).toBe(false)
    const unknown = Object.assign(new Error('unknown'), { name: 'RelaySubmissionUnknownError', code: 'VF_SUBMISSION_UNKNOWN' })
    expect(isExpectedOnChainRejection(unknown)).toBe(false)
  })
})
