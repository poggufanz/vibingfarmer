import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

const FAKE_STELLAR = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$FAKE_STELLAR_LOG"
if [ "\${1:-}" = "keys" ] && [ "\${2:-}" = "address" ]; then
  echo "GADMIN0000000000000000000000000000000000000000000000000"
  exit 0
fi
if [ "\${1:-}" = "keys" ] && [ "\${2:-}" = "generate" ]; then
  exit 0
fi
if [ "\${1:-}" = "contract" ] && [ "\${2:-}" = "build" ]; then
  exit 0
fi
if [ "\${1:-}" = "contract" ] && [ "\${2:-}" = "id" ] && [ "\${3:-}" = "asset" ]; then
  echo "CASSETTOKEN000000000000000000000000000000000000000000000"
  exit 0
fi
if [ "\${1:-}" = "contract" ] && [ "\${2:-}" = "asset" ]; then
  exit 0
fi
if [ "\${1:-}" = "contract" ] && [ "\${2:-}" = "deploy" ]; then
  n=$(cat "$FAKE_STELLAR_DIR/count" 2>/dev/null || echo 0)
  n=$((n + 1))
  echo "$n" > "$FAKE_STELLAR_DIR/count"
  echo "CDEPLOY$n"
  exit 0
fi
if [ "\${1:-}" = "contract" ] && [ "\${2:-}" = "invoke" ]; then
  if [ "\${FAIL_AUTHORIZE:-0}" = "1" ] && [[ " $* " == *" authorize "* ]]; then
    echo "fake authorize failure" >&2
    exit 1
  fi
  exit 0
fi
exit 0
`

function baseDeployments() {
  return {
    network: 'testnet',
    registry: 'CREGISTRY',
    agentAccountWasmHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    demoAgentAccount: 'CDEMOAGENT',
    relayer: 'GREL',
    fundingRouter: { address: 'CROUTER' },
    sentinel: { keep: true },
    vault: {
      address: 'COLDVAULT',
      token: 'COLDTOKEN',
      decimals: 7,
      shareSymbol: 'vfVLT',
      custom: 'keep-me',
    },
    autofarmVault: { address: 'COLDAUTOFARM', admin: 'GOLDADMIN' },
    strategy1: { address: 'COLDSTRATEGY' },
  }
}

function makeFixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'vf-deploy-scripts-'))
  const binDir = path.join(root, 'fake-bin')
  const stateDir = path.join(root, 'fake-state')
  const logFile = path.join(root, 'stellar.log')
  mkdirSync(path.join(root, 'scripts', 'soroban'), { recursive: true })
  mkdirSync(path.join(root, 'deployments'), { recursive: true })
  mkdirSync(
    path.join(root, 'soroban', 'target', 'wasm32-unknown-unknown', 'release'),
    { recursive: true }
  )
  mkdirSync(binDir)
  mkdirSync(stateDir)
  for (const file of [
    'scripts/redeploy-testnet.sh',
    'scripts/soroban/deploy-seed.sh',
    'scripts/soroban/deploy-autofarm.sh',
  ]) {
    copyFileSync(path.join(repoRoot, file), path.join(root, file))
  }
  for (const wasm of [
    'registry.wasm',
    'autofarm_vault.wasm',
    'attestation.wasm',
    'blend_strategy.wasm',
  ]) {
    writeFileSync(
      path.join(root, 'soroban', 'target', 'wasm32-unknown-unknown', 'release', wasm),
      ''
    )
  }
  writeFileSync(
    path.join(root, 'deployments', 'stellar-testnet.json'),
    `${JSON.stringify(baseDeployments(), null, 2)}\n`
  )
  const fakeStellar = path.join(binDir, 'stellar')
  writeFileSync(fakeStellar, FAKE_STELLAR)
  chmodSync(fakeStellar, 0o755)
  const env = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH}`,
    FAKE_STELLAR_LOG: logFile,
    FAKE_STELLAR_DIR: stateDir,
  }
  for (const key of ['BLEND_POOL', 'BLEND_USDC', 'USDC_TOKEN', 'KEEPER_ADDRESS', 'FAIL_AUTHORIZE']) {
    delete env[key]
  }
  return { root, env, logFile }
}

function cleanup(fixture) {
  rmSync(fixture.root, { recursive: true, force: true })
}

function readLog(fixture) {
  return existsSync(fixture.logFile) ? readFileSync(fixture.logFile, 'utf8') : ''
}

function readDeployments(fixture) {
  return JSON.parse(
    readFileSync(path.join(fixture.root, 'deployments', 'stellar-testnet.json'), 'utf8')
  )
}

function runBash(fixture, script, args = [], extraEnv = {}) {
  return spawnSync('bash', [path.join(fixture.root, script), ...args], {
    cwd: fixture.root,
    env: { ...fixture.env, ...extraEnv },
    encoding: 'utf8',
  })
}

function assertAtomicNoTempFiles(fixture) {
  assert.deepEqual(readdirSync(path.join(fixture.root, 'deployments')), [
    'stellar-testnet.json',
  ])
}

function registryAuthorizeLines(log) {
  return log
    .split('\n')
    .filter((line) => line.includes('contract invoke') && line.includes(' authorize '))
}

test('deploy-seed merges JSON keys atomically, skips set_pool, and uses authorize(agent)', () => {
  const fixture = makeFixture()
  try {
    const result = runBash(fixture, 'scripts/soroban/deploy-seed.sh')
    assert.equal(result.status, 0, result.stderr || result.stdout)
    const log = readLog(fixture)
    assert.doesNotMatch(log, /set_pool/)
    const data = readDeployments(fixture)
    assert.deepEqual(data.sentinel, { keep: true })
    assert.equal(data.fundingRouter.address, 'CROUTER')
    assert.equal(data.registry, 'CREGISTRY')
    assert.equal(data.vault.address, 'CDEPLOY1')
    assert.equal(data.vault.token, 'CASSETTOKEN000000000000000000000000000000000000000000000')
    assert.equal(data.vault.custom, 'keep-me')
    assert.equal(data.vault.decimals, 7)
    assert.equal(data.vault.shareSymbol, 'vfVLT')
    const lines = registryAuthorizeLines(log)
    assert.equal(lines.length, 1)
    assert.match(lines[0], /--id CREGISTRY/)
    assert.match(lines[0], /authorize --agent CDEMOAGENT/)
    assert.doesNotMatch(lines[0], /--owner|--vault|--token|--cap_per_period/)
    assertAtomicNoTempFiles(fixture)
  } finally {
    cleanup(fixture)
  }
})

test('deploy-seed records BLEND_POOL without invoking a nonexistent set_pool', () => {
  const fixture = makeFixture()
  try {
    const result = runBash(fixture, 'scripts/soroban/deploy-seed.sh', [], {
      USDC_TOKEN: 'CBLENDUSDC',
      BLEND_POOL: 'CBLENDPOOL',
    })
    assert.equal(result.status, 0, result.stderr || result.stdout)
    const log = readLog(fixture)
    assert.doesNotMatch(log, /set_pool/)
    const data = readDeployments(fixture)
    assert.equal(data.vault.token, 'CBLENDUSDC')
    assert.equal(data.vault.blendPool, 'CBLENDPOOL')
    assert.deepEqual(data.sentinel, { keep: true })
    assertAtomicNoTempFiles(fixture)
  } finally {
    cleanup(fixture)
  }
})

test('deploy-autofarm uses USDC_TOKEN and BLEND_POOL overrides and records vault/strategy/keeper', () => {
  const fixture = makeFixture()
  try {
    const result = runBash(fixture, 'scripts/soroban/deploy-autofarm.sh', [], {
      USDC_TOKEN: 'CNEWUSDC',
      BLEND_POOL: 'CNEWPOOL',
      KEEPER_ADDRESS: 'GNEWKEEPER',
    })
    assert.equal(result.status, 0, result.stderr || result.stdout)
    const log = readLog(fixture)
    assert.match(log, /--token CNEWUSDC/)
    assert.match(log, /--pool CNEWPOOL/)
    assert.doesNotMatch(log, /set_pool/)
    const data = readDeployments(fixture)
    assert.deepEqual(data.sentinel, { keep: true })
    assert.equal(data.autofarmVault.address, 'CDEPLOY1')
    assert.equal(data.autofarmVault.token, 'CNEWUSDC')
    assert.equal(data.autofarmVault.keeper, 'GNEWKEEPER')
    assert.deepEqual(data.autofarmVault.strategies, ['CDEPLOY2'])
    assert.equal(data.autofarmVault.admin, 'GOLDADMIN')
    assert.equal(data.strategy1.address, 'CDEPLOY2')
    assert.equal(data.strategy1.vault, 'CDEPLOY1')
    assert.equal(data.strategy1.pool, 'CNEWPOOL')
    assert.equal(data.strategy1.token, 'CNEWUSDC')
    assert.equal(data.keeper, 'GNEWKEEPER')
    const lines = registryAuthorizeLines(log)
    assert.equal(lines.length, 1)
    assert.match(lines[0], /authorize --agent CDEMOAGENT/)
    assert.doesNotMatch(lines[0], /--owner|--vault|--token|--cap_per_period/)
    assertAtomicNoTempFiles(fixture)
  } finally {
    cleanup(fixture)
  }
})

test('deploy-autofarm falls back to the current token and Blend pool when overrides are unset', () => {
  const fixture = makeFixture()
  try {
    const result = runBash(fixture, 'scripts/soroban/deploy-autofarm.sh', [], {
      KEEPER_ADDRESS: 'GKEEPER',
    })
    assert.equal(result.status, 0, result.stderr || result.stdout)
    const log = readLog(fixture)
    assert.match(log, /--token CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU/)
    assert.match(log, /--pool CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF/)
    const data = readDeployments(fixture)
    assert.equal(data.keeper, 'GKEEPER')
    assertAtomicNoTempFiles(fixture)
  } finally {
    cleanup(fixture)
  }
})

test('auth failure after JSON write exits non-zero and says addresses were already saved', () => {
  for (const [script, env] of [
    ['scripts/soroban/deploy-seed.sh', {}],
    [
      'scripts/soroban/deploy-autofarm.sh',
      { USDC_TOKEN: 'CNEWUSDC', BLEND_POOL: 'CNEWPOOL', KEEPER_ADDRESS: 'GNEWKEEPER' },
    ],
  ]) {
    const fixture = makeFixture()
    try {
      const result = runBash(fixture, script, [], { ...env, FAIL_AUTHORIZE: '1' })
      assert.notEqual(result.status, 0)
      const output = `${result.stdout}\n${result.stderr}`
      assert.match(output, /already saved/i)
      const data = readDeployments(fixture)
      if (script.endsWith('deploy-seed.sh')) {
        assert.equal(data.vault.address, 'CDEPLOY1')
      } else {
        assert.equal(data.autofarmVault.address, 'CDEPLOY1')
        assert.equal(data.strategy1.address, 'CDEPLOY2')
        assert.equal(data.keeper, 'GNEWKEEPER')
      }
      assert.deepEqual(data.sentinel, { keep: true })
      assertAtomicNoTempFiles(fixture)
    } finally {
      cleanup(fixture)
    }
  }
})

test('redeploy --from=deploy rejects missing BLEND_POOL/BLEND_USDC/KEEPER_ADDRESS before installing anything', () => {
  const complete = {
    BLEND_POOL: 'CBLENDPOOL',
    BLEND_USDC: 'CBLENDUSDC',
    KEEPER_ADDRESS: 'GKEEPER',
  }
  for (const missing of Object.keys(complete)) {
    const fixture = makeFixture()
    try {
      const env = { ...complete }
      delete env[missing]
      const result = runBash(fixture, 'scripts/redeploy-testnet.sh', ['--from=deploy'], env)
      assert.notEqual(result.status, 0, `${missing} missing must fail`)
      const output = `${result.stdout}\n${result.stderr}`
      assert.match(output, new RegExp(missing))
      assert.equal(readLog(fixture), '', `${missing} check must run before anything is installed`)
      assert.deepEqual(readDeployments(fixture), baseDeployments())
    } finally {
      cleanup(fixture)
    }
  }
})

test('redeploy --from=deploy runs both deploy scripts when all three addresses are set', () => {
  const fixture = makeFixture()
  try {
    const result = runBash(fixture, 'scripts/redeploy-testnet.sh', ['--from=deploy'], {
      BLEND_POOL: 'CBLENDPOOL',
      BLEND_USDC: 'CBLENDUSDC',
      KEEPER_ADDRESS: 'GKEEPER',
    })
    assert.equal(result.status, 0, result.stderr || result.stdout)
    const log = readLog(fixture)
    assert.match(log, /--token CBLENDUSDC/)
    assert.match(log, /--pool CBLENDPOOL/)
    assert.equal(registryAuthorizeLines(log).length, 2)
    const data = readDeployments(fixture)
    assert.equal(data.keeper, 'GKEEPER')
    assert.equal(data.autofarmVault.token, 'CBLENDUSDC')
    assert.deepEqual(data.sentinel, { keep: true })
    assertAtomicNoTempFiles(fixture)
  } finally {
    cleanup(fixture)
  }
})
