import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'

const SMOKE = readFileSync(new URL('./smoke-lifeboat.mjs', import.meta.url), 'utf8')
const WHALE = readFileSync(new URL('./whale-sim.mjs', import.meta.url), 'utf8')

describe('lifeboat smoke cleanup and whale threshold', () => {
  test('aborts and awaits the radar in finally on success or failure', () => {
    expect(SMOKE).toMatch(/try \{[\s\S]*const engageMs = await until[\s\S]*\} finally \{[\s\S]*ac\.abort\(\)[\s\S]*await radar[\s\S]*\}/)
  })

  test('whale attack fails when the drop misses the engage threshold', () => {
    expect(WHALE).toMatch(/dropBps < 3000[\s\S]*throw new Error/)
    expect(WHALE).not.toContain('WARN: drop below the 3000 bps')
  })
})
