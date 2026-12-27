import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')
const script = path.join(here, 'artifact-checksums.mjs')

function sha256(content) {
  return createHash('sha256').update(content).digest('hex')
}

test('writes sorted SHA-256 lines for built web, extension, and Soroban wasm artifacts', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'vf-artifacts-'))
  try {
    const web = path.join(root, 'dist')
    const extension = path.join(root, 'extension-dist')
    const soroban = path.join(root, 'release')
    mkdirSync(path.join(web, 'assets'), { recursive: true })
    mkdirSync(extension, { recursive: true })
    mkdirSync(soroban, { recursive: true })
    writeFileSync(path.join(web, 'index.html'), 'web-index')
    writeFileSync(path.join(web, 'assets', 'app.js'), 'web-app')
    writeFileSync(path.join(extension, 'manifest.json'), '{"manifest_version":3}')
    writeFileSync(path.join(soroban, 'agent_account.wasm'), 'wasm-agent')
    writeFileSync(path.join(soroban, 'registry.wasm'), 'wasm-registry')
    writeFileSync(path.join(soroban, 'README.txt'), 'not-a-wasm')
    const out = path.join(root, 'SHA256SUMS.txt')

    const result = spawnSync(
      process.execPath,
      [script, '--web', web, '--extension', extension, '--soroban', soroban, '--out', out],
      { encoding: 'utf8' }
    )
    assert.equal(result.status, 0, result.stderr)
    assert.equal(
      readFileSync(out, 'utf8'),
      [
        `${sha256('{"manifest_version":3}')}  extension/manifest.json`,
        `${sha256('wasm-agent')}  soroban/agent_account.wasm`,
        `${sha256('wasm-registry')}  soroban/registry.wasm`,
        `${sha256('web-app')}  web/assets/app.js`,
        `${sha256('web-index')}  web/index.html`,
      ].join('\n') + '\n'
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('fails closed when an explicitly requested artifact directory is missing', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'vf-artifacts-missing-'))
  try {
    const result = spawnSync(
      process.execPath,
      [script, '--web', path.join(root, 'missing'), '--out', path.join(root, 'SUMS')],
      { encoding: 'utf8' }
    )
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /missing|not found|no built artifacts/i)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('CI writes and uploads artifact checksum manifests without attestation, permissions, or release changes', () => {
  const workflow = readFileSync(path.join(repoRoot, '.github', 'workflows', 'frontend.yml'), 'utf8')
  assert.match(
    workflow,
    /node \.\.\/scripts\/ci\/artifact-checksums\.mjs --web dist --extension extension-dist/
  )
  assert.match(
    workflow,
    /node \.\.\/scripts\/ci\/artifact-checksums\.mjs --soroban target\/wasm32v1-none\/release/
  )
  assert.match(workflow, /upload-artifact@v4/)
  assert.doesNotMatch(workflow, /attestations|attest-build-provenance|id-token:\s*write/)
  assert.doesNotMatch(workflow, /gh release upload|action-gh-release|release upload/i)
  assert.match(workflow, /^permissions:\n {2}contents: read$/m)
})
