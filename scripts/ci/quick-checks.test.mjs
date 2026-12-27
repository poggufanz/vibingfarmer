import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')
const quickChecksPath = path.join(repoRoot, 'scripts', 'quick-checks.sh')
const hookPath = path.join(repoRoot, '.githooks', 'pre-commit')

test('local quick checks mirror the fast CI gates and the pre-commit hook delegates to them', () => {
  assert.equal(existsSync(quickChecksPath), true)
  assert.equal(existsSync(hookPath), true)
  assert.ok(statSync(quickChecksPath).mode & 0o111, 'quick-checks.sh must be executable')
  assert.ok(statSync(hookPath).mode & 0o111, 'pre-commit hook must be executable')

  const quick = readFileSync(quickChecksPath, 'utf8')
  for (const command of [
    'npm run lint:ci',
    'npm run format:check',
    'npm run brand:check',
    'npm run lint:backend',
  ]) {
    assert.match(quick, new RegExp(command.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  }
  assert.match(quick, /node --test/)

  const hook = readFileSync(hookPath, 'utf8')
  assert.match(hook, /scripts\/quick-checks\.sh/)
  assert.doesNotMatch(hook, /git config/)
  assert.doesNotMatch(quick, /git config/)

  const workflow = readFileSync(path.join(repoRoot, '.github', 'workflows', 'frontend.yml'), 'utf8')
  for (const command of [
    'npm run lint:ci',
    'npm run format:check',
    'npm run brand:check',
    'npm run lint:backend',
  ]) {
    assert.match(workflow, new RegExp(command.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  }
})

test('contributor docs document opt-in hooks without automatic configuration', () => {
  const docs = [
    readFileSync(path.join(repoRoot, 'README.md'), 'utf8'),
    readFileSync(path.join(repoRoot, 'GETTING_STARTED.md'), 'utf8'),
  ].join('\n')
  assert.match(docs, /scripts\/quick-checks\.sh/)
  assert.match(docs, /git config core\.hooksPath \.githooks/)
  assert.match(docs, /opt-in|opt in|manual/i)
  assert.doesNotMatch(docs, /postinstall.*hooksPath/i)
})
