import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'

const SOURCE = readFileSync(new URL('./stellar-relay-smoke.mjs', import.meta.url), 'utf8')

describe('stellar relay smoke', () => {
  test('sponsors an allowlisted operation through the real relay guard instead of bypassing it', () => {
    expect(SOURCE).not.toMatch(/vaultAddr:\s*['"]{2}/)
    expect(SOURCE).not.toMatch(/\.call\(['"]decimals['"]\)/)
    expect(SOURCE).toMatch(/Operation\.createCustomContract\(/)
    expect(SOURCE).toMatch(/deployments\.smartAccount\.accountWasmHash/)
    expect(SOURCE).toMatch(/deployments\.smartAccount\.webauthnVerifierAddress/)
    expect(SOURCE).toMatch(/accountWasmHash:\s*relayConfig\.accountWasmHash/)
    expect(SOURCE).toMatch(/readAccountAuthorization/)
  })

  test('loads the same fail-closed relay configuration the server handler uses', () => {
    expect(SOURCE).toContain("from '../api/stellar-relay.js'")
    expect(SOURCE).toContain('loadStellarRelayConfig')
    expect(SOURCE).toContain('vaultAddr: relayConfig.vaultAddress')
    expect(SOURCE).toContain('agentWasmHashes: relayConfig.agentWasmHashes')
  })
})
