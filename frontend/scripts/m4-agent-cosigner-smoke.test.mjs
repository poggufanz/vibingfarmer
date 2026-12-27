import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'

const SOURCE = readFileSync(new URL('./m4-agent-cosigner-smoke.mjs', import.meta.url), 'utf8')

describe('m4 agent cosigner smoke', () => {
  test('relays the already signed enforcing XDR from buildAgentDeposit without reserializing', () => {
    expect(SOURCE).not.toContain('TransactionBuilder.fromEnvelope')
    expect(SOURCE).not.toContain('signAgentDepositEntries')
    expect(SOURCE).toMatch(/await buildAgentDeposit\(\{[\s\S]*agentAddress: smartAccountId,[\s\S]*relayer,[\s\S]*sessionKey,[\s\S]*server,[\s\S]*\}\)/)
    expect(SOURCE).toMatch(/return submitViaRelay\(\{ xdr \}\)/)
  })

  test('fails closed on missing share gain and unproven over-cap rejection', () => {
    expect(SOURCE).toMatch(/depositResult\?\.status !== 'SUCCESS'[\s\S]*process\.exitCode = 1/)
    expect(SOURCE).toContain('if (!capPolicyAddress) {')
    expect(SOURCE).toContain('isExpectedOnChainRejection(err)')
    expect(SOURCE).not.toContain('[EXPECTED] Over-cap NOT rejected')
    expect(SOURCE).not.toContain('[WARN] Over-cap deposit was NOT rejected')
  })
})
