// Real-browser check: the shared compiler (Web Crypto) must produce the exact same
// canonical JSON and digest as the server/Node fixed vector.
import { test, expect } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const vector = JSON.parse(
  readFileSync(fileURLToPath(new URL('../src/strategy/__tests__/playbookVector.json', import.meta.url)), 'utf8')
)

test('browser compiler matches the fixed server digest vector', async ({ page }) => {
  await page.goto('/visual/')
  const out = await page.evaluate(async ({ playbook, compilerVersion }) => {
    const mod = await import('/src/strategy/playbookCompiler.js')
    return mod.compilePlaybook(playbook, { compilerVersion })
  }, vector)
  expect(out.ok).toBe(true)
  expect(out.canonical).toBe(vector.canonical)
  expect(out.digest).toBe(vector.digest)
})
