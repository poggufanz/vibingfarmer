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
})
