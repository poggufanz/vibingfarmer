import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const script = new URL('./generate-wallet-contract-manifest.mjs', import.meta.url)

describe('generate-wallet-contract-manifest CLI entrypoint', () => {
  it('runs when its path contains spaces and non-ASCII characters', () => {
    const root = mkdtempSync(join(tmpdir(), 'vf-manifest-entry-'))
    try {
      const directory = join(root, 'space dir ü')
      mkdirSync(directory, { recursive: true })
      const copy = join(directory, 'generate-wallet-contract-manifest.mjs')
      cpSync(script, copy)

      const result = spawnSync(process.execPath, [copy, '--check'], { encoding: 'utf8' })

      expect(result.status).toBe(0)
      expect(result.stdout).toMatch(/--check: contract not present locally/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
