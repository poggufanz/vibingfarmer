// Unused strategy-level council modules must stay removed, and docs must not advertise them.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

const REMOVED = [
  '../councilLoop.js',
  '../riskCouncil.js',
  '../riskParams.js',
  '../riskMetrics.js',
  '../behavioral.js',
  '../complianceCorpus.js',
  '../permissionLayer.js',
]

describe('unused council modules removed', () => {
  it.each(REMOVED)('%s is not importable', async (spec) => {
    await expect(import(spec)).rejects.toThrow()
  })

  it('docs no longer claim the removed councilLoop is active', () => {
    const features = readFileSync(new URL('../../../../FEATURES.md', import.meta.url), 'utf8')
    const howItWorks = readFileSync(
      new URL('../../../../docs-site/how-it-works.md', import.meta.url),
      'utf8'
    )
    expect(features).not.toMatch(/councilLoop\.js/)
    expect(howItWorks).not.toMatch(/councilLoop\.js/)
  })
})
