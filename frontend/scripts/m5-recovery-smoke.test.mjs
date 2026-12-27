import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'

const SOURCE = readFileSync(new URL('./m5-recovery-smoke.mjs', import.meta.url), 'utf8')

describe('m5 recovery smoke negative gate', () => {
  test('calls buildAgentDeposit with the real API and submits through the relayer', () => {
    expect(SOURCE).not.toContain('signAgentDepositEntries')
    expect(SOURCE).not.toContain('source: smartAccountId')
    expect(SOURCE).toMatch(/buildAgentDeposit\(\{\s*agentAddress: smartAccountId,[\s\S]*amount: DEPOSIT_AMOUNT,[\s\S]*relayer,[\s\S]*sessionKey,[\s\S]*server,[\s\S]*\}\)/)
    expect(SOURCE).toMatch(/const result = await submitViaRelay\(\{ xdr \}\)/)
  })

  test('passes only for an expected on-chain rejection', () => {
    expect(SOURCE).toContain('isExpectedOnChainRejection(err)')
    expect(SOURCE).toContain('NEGATIVE FAILED: rejection was not an on-chain')
  })
})
