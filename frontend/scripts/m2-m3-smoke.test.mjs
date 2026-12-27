import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'

const M2 = readFileSync(new URL('./m2-send-smoke.mjs', import.meta.url), 'utf8')
const M3 = readFileSync(new URL('./m3-deposit-smoke.mjs', import.meta.url), 'utf8')

describe('m2/m3 smoke gates', () => {
  test('recording simulation failures before auth entries fail instead of exiting 0', () => {
    expect(M2).not.toContain('auth ? 1 : 0')
    expect(M3).not.toContain('auth ? 1 : 0')
    expect(M2).toMatch(/process\.exitCode = 1 \/\/ auth entries were never reached; passkey gate not proven/)
    expect(M3).toMatch(/process\.exitCode = 1 \/\/ auth entries were never reached; passkey gate not proven/)
  })

  test('m3 --submit fails when the relay is unavailable or shares do not increase', () => {
    expect(M3).toMatch(/if \(!relayed\) \{[\s\S]*process\.exitCode = 1/)
    expect(M3).toMatch(/shares did not increase after relayed deposit[\s\S]*process\.exitCode = 1/)
  })
})
