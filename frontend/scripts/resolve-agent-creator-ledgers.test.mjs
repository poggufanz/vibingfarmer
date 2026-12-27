import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'

const SOURCE = readFileSync(new URL('./resolve-agent-creator-ledgers.mjs', import.meta.url), 'utf8')

describe('resolve-agent-creator-ledgers failure path', () => {
  test('marks unresolved pinned targets as mismatched', () => {
    expect(SOURCE).toContain("if (ledgerResolutionFailed(t, { ledger })) mismatched = true")
    expect(SOURCE).toMatch(/ledger == null[\s\S]*ledgerResolutionFailed/)
    expect(SOURCE).not.toMatch(/UNRESOLVED[\s\S]*\(\)\n\s*continue/)
  })
})
