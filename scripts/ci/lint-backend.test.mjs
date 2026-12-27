import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')
const configPath = path.join(repoRoot, 'eslint.backend.config.mjs')
const legacyConfigPath = path.join(repoRoot, 'frontend', 'eslint.backend.config.mjs')
const runnerPath = path.join(here, 'lint-backend.mjs')

test('backend ESLint config targets relayer, keeper, and scripts with real-error rules only', async () => {
  assert.equal(existsSync(configPath), true, 'backend ESLint config must live at repo root')
  assert.equal(
    existsSync(legacyConfigPath),
    false,
    'backend ESLint config must not live under frontend/'
  )
  assert.equal(existsSync(runnerPath), true, 'backend ESLint runner must exist')
  const rootRequire = createRequire(path.join(repoRoot, 'package.json'))
  const { ESLint } = rootRequire('eslint')
  const eslint = new ESLint({ cwd: repoRoot, overrideConfigFile: configPath })

  const [errorResult] = await eslint.lintText('const value = 1\nexport default value\n', {
    filePath: path.join(repoRoot, 'relayer', '__lint_probe__.mjs'),
  })
  assert.equal(errorResult.errorCount, 0)

  const [badResult] = await eslint.lintText('const value = 1\nvalue = 2\nexport { value }\n', {
    filePath: path.join(repoRoot, 'keeper', '__lint_probe__.mjs'),
  })
  assert.equal(badResult.errorCount, 1)
  assert.equal(badResult.messages[0].ruleId, 'no-const-assign')

  const [emptyCatch] = await eslint.lintText(
    'export function ignore() {\n  try {\n    console.log("ok")\n  } catch {}\n}\n',
    { filePath: path.join(repoRoot, 'scripts', '__lint_probe__.mjs') }
  )
  assert.equal(emptyCatch.errorCount, 0)
})

test('package scripts expose the backend ESLint runner without reformatting code', () => {
  for (const packagePath of [
    path.join(repoRoot, 'relayer', 'package.json'),
    path.join(repoRoot, 'keeper', 'package.json'),
  ]) {
    const pkg = JSON.parse(readFileSync(packagePath, 'utf8'))
    assert.equal(pkg.scripts.lint, 'node ../scripts/ci/lint-backend.mjs')
  }
  const frontend = JSON.parse(readFileSync(path.join(repoRoot, 'frontend', 'package.json'), 'utf8'))
  assert.equal(frontend.scripts['lint:backend'], 'node ../scripts/ci/lint-backend.mjs')
  const root = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
  assert.equal(root.scripts['lint:backend'], 'node scripts/ci/lint-backend.mjs')
  assert.equal(root.devDependencies.eslint, '9.39.4')
  assert.equal(root.devDependencies['@eslint/js'], '9.39.4')
  assert.equal(root.devDependencies.globals, '17.6.0')
})
