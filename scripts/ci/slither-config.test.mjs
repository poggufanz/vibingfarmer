import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')

test('Slither is pinned to an exact version and uses the repository config', () => {
  const requirementsPath = path.join(repoRoot, 'base-contracts', 'requirements-slither.txt')
  assert.equal(existsSync(requirementsPath), true)
  const requirements = readFileSync(requirementsPath, 'utf8')
  const match = requirements.match(/^slither-analyzer==([0-9]+\.[0-9]+\.[0-9]+)$/m)
  assert.ok(match, 'slither-analyzer must be pinned to an exact semver')
  assert.match(requirements, /^solc-select==[0-9]+\.[0-9]+\.[0-9]+$/m)

  const script = readFileSync(path.join(here, 'slither.sh'), 'utf8')
  assert.match(script, /requirements-slither\.txt/)
  assert.match(script, /slither \. --config "\$CONFIG" --fail-high/)
  assert.match(script, /slither --version/)

  const config = JSON.parse(readFileSync(path.join(repoRoot, 'slither.config.json'), 'utf8'))
  assert.equal(config.filter_paths, 'lib/|test/')
  assert.equal(config.exclude_informational, false)
  assert.equal(config.exclude_low, false)
})

test('Slither is not wired as a blocking release-gate job while existing findings remain', () => {
  const workflow = readFileSync(path.join(repoRoot, '.github', 'workflows', 'frontend.yml'), 'utf8')
  assert.doesNotMatch(workflow, /\bslither\s+\.|slither-analyzer|slither-action/i)
  const releaseGate = readFileSync(path.join(here, 'release-gate.mjs'), 'utf8')
  assert.doesNotMatch(releaseGate, /\bslither\b/i)
})
