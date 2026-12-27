import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const roots = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('check-brand-assets', () => {
  it('reports a null manifest entry as a clean finding instead of throwing a TypeError', () => {
    const root = mkdtempSync(join(tmpdir(), 'vf-brand-check-'))
    roots.push(root)
    mkdirSync(join(root, 'scripts'), { recursive: true })
    mkdirSync(join(root, 'src'), { recursive: true })
    mkdirSync(join(root, 'public', 'brand'), { recursive: true })
    cpSync(join(here, 'check-brand-assets.mjs'), join(root, 'scripts', 'check-brand-assets.mjs'))
    cpSync(join(here, '..', 'src', 'design'), join(root, 'src', 'design'), { recursive: true })
    writeFileSync(join(root, 'public', 'brand', 'assets.manifest.json'), '[null]\n')

    const result = spawnSync(
      process.execPath,
      [join(root, 'scripts', 'check-brand-assets.mjs')],
      { encoding: 'utf8' }
    )

    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/brand:check FAILED/)
    expect(result.stderr).toMatch(/manifest entry must be an object/)
    expect(result.stderr).not.toMatch(/TypeError/)
  })
})
