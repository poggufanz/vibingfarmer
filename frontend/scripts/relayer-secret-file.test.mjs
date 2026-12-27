import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'
import { updateRelayerSecret } from './relayer-secret-file.mjs'

const OLD = `S${'A'.repeat(55)}`
const NEW = `S${'B'.repeat(55)}`

describe('updateRelayerSecret', () => {
  test('replaces the whole active value instead of leaving the old suffix', () => {
    const out = updateRelayerSecret(`OTHER=1\nSTELLAR_RELAYER_SECRET=${OLD}\nKEEP=2\n`, NEW)
    expect(out).toContain(`STELLAR_RELAYER_SECRET=${NEW}\n`)
    expect(out).not.toContain(`${NEW}${OLD}`)
    expect(out).toContain('OTHER=1')
    expect(out).toContain('KEEP=2')
  })

  test('leaves commented assignments untouched', () => {
    const out = updateRelayerSecret(`#STELLAR_RELAYER_SECRET=${OLD}\nSTELLAR_RELAYER_SECRET=${OLD}\n`, NEW)
    expect(out).toContain(`#STELLAR_RELAYER_SECRET=${OLD}`)
    expect(out).toContain(`STELLAR_RELAYER_SECRET=${NEW}\n`)
  })

  test('appends an active assignment when only a commented one exists', () => {
    const out = updateRelayerSecret(`#STELLAR_RELAYER_SECRET=${OLD}\n`, NEW)
    expect(out).toContain(`#STELLAR_RELAYER_SECRET=${OLD}`)
    expect(out).toContain(`STELLAR_RELAYER_SECRET=${NEW}\n`)
  })

  test('the generator uses the whole-line updater and exits nonzero on failure', () => {
    const source = readFileSync(new URL('./generate-relayer.js', import.meta.url), 'utf8')
    expect(source).toContain('updateRelayerSecret(content, secret)')
    expect(source).not.toContain("content.replace(\n      'STELLAR_RELAYER_SECRET='")
    expect(source).toMatch(/process\.exitCode = 1/)
  })
})
