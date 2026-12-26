// Guards the hex parsers against the deprecated String.prototype.substr API.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const read = (relativePath) =>
  readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8')

describe('hex parsers use slice, not substr', () => {
  it('orchestrator hexToBytes32 does not call substr', () => {
    expect(read('../orchestrator/orchestrator.js')).not.toMatch(/\.substr\(/)
  })

  it('reusePreflight hexToBytes does not call substr', () => {
    expect(read('../strategy/reusePreflight.js')).not.toMatch(/\.substr\(/)
  })
})
