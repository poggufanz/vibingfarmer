import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const SOURCE = readFileSync(new URL('../../smoke/grant-burn-e2e.mjs', import.meta.url), 'utf8')

describe('grant-burn-e2e smoke API wiring', () => {
  it('imports the orchestrator farm flow and uses the v3 mandate/farm fields', () => {
    expect(SOURCE).toContain("../../frontend/src/orchestrator/crossChainFarm.js")
    expect(SOURCE).not.toContain("../../frontend/src/crossChainFarm.js")
    expect(SOURCE).not.toContain('mint-unwind-mandate')
    expect(SOURCE).toContain('mandateId,')
    expect(SOURCE).toContain('capability,')
    expect(SOURCE).toContain('bindingId: postedMandate.bindingId')
    expect(SOURCE).toContain('bindingHash: postedMandate.bindingHash')
    expect(SOURCE).toContain('journalStorage')
    expect(SOURCE).toContain('allocationId: `${runId}:bridge:${poolEntry.proxyTarget}`')
    expect(SOURCE).not.toContain('getMandateStatus(mandate.approval')
  })
})
