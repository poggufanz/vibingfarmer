import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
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
  if [ "\${FAIL_ASSET_DEPLOY:-0}" = "1" ]; then
    echo "fake asset deploy failure" >&2
    exit 1
  fi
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
  if [ "\${FAIL_ASSET_PROBE:-0}" = "1" ] && [[ " $* " == *" decimals "* ]]; then
    echo "fake asset probe failure" >&2
    exit 1
  fi
  if [ "\${FAIL_AUTHORIZE:-0}" = "1" ] && [[ " $* " == *" authorize "* ]]; then
    echo "fake authorize failure" >&2
    exit 1
  fi
  exit 0
fi
exit 0
`

const WASM_CONTENTS = {
  'registry.wasm': 'registry-wasm-bytes',
  'autofarm_vault.wasm': 'autofarm-vault-wasm-bytes',
  'attestation.wasm': 'attestation-wasm-bytes',
  'blend_strategy.wasm': 'blend-strategy-wasm-bytes',
}

function sha256Hex(content) {
  return createHash('sha256').update(content).digest('hex')
}

function baseDeployments() {
  return {
    network: 'testnet',
    registry: 'CREGISTRY',
    agentAccountWasmHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    demoAgentAccount: 'CDEMOAGENT',
    relayer: 'GREL',
    crossChainRelayer: 'GAYFSHJXQHXK4CBTULSQWI5MU5XCVTNKGNPZAN5ZEERO4VKTJQHUAADL',
    fundingRouter: { address: 'CROUTER', addressV2: 'CROUTERV2', token: 'CUSDC' },
    exitRouter: { address: 'CEXITROUTER' },
    attestation: 'CATTESTATION',
    sentinel: { keep: true },
    vault: {
      address: 'COLDVAULT',
      token: 'COLDTOKEN',
      decimals: 7,
      shareSymbol: 'vfVLT',
      admin: 'GOLDVAULTADMIN0000000000000000000000000000000000000000000000',
      wasmHash: '1'.repeat(64),
      deployTx: 'old-vault-deploy-tx',
      deployedAt: '2020-01-01',
      mandateAuthority: 'GOLDVAULTMANDATE0000000000000000000000000000000000000000000',
      custom: 'keep-me',
    },
    autofarmVault: {
      address: 'COLDAUTOFARM',
      admin: 'GOLDADMIN000000000000000000000000000000000000000000000000',
      wasmHash: '2'.repeat(64),
      deployTx: 'old-autofarm-deploy-tx',
      deployedAt: '2020-01-02',
      mandateAuthority: 'GOLDAUTOFARMMANDATE000000000000000000000000000000000000000',
      custom: 'stale-autofarm',
    },
    strategy1: {
      address: 'COLDSTRATEGY',
      wasmHash: '3'.repeat(64),
      deployTx: 'old-strategy-deploy-tx',
      deployedAt: '2020-01-03',
      mandateAuthority: 'GOLDSTRATEGYMANDATE0000000000000000000000000000000000000000',
      custom: 'stale-strategy',
    },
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
  for (const [wasm, content] of Object.entries(WASM_CONTENTS)) {
    writeFileSync(
      path.join(root, 'soroban', 'target', 'wasm32-unknown-unknown', 'release', wasm),
      content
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
  for (const key of ['BLEND_POOL', 'BLEND_USDC', 'USDC_TOKEN', 'KEEPER_ADDRESS', 'FAIL_AUTHORIZE', 'FAIL_ASSET_DEPLOY', 'FAIL_ASSET_PROBE']) {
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

test('deploy-seed replaces the changed vault whole, preserves untouched top-level keys, skips set_pool, and uses authorize(agent)', () => {
  const fixture = makeFixture()
  try {
    const old = baseDeployments()
    const result = runBash(fixture, 'scripts/soroban/deploy-seed.sh')
    assert.equal(result.status, 0, result.stderr || result.stdout)
    const log = readLog(fixture)
    assert.doesNotMatch(log, /set_pool/)
    const data = readDeployments(fixture)
    assert.deepEqual(data.sentinel, { keep: true })
    assert.equal(data.crossChainRelayer, old.crossChainRelayer)
    assert.deepEqual(data.fundingRouter, old.fundingRouter)
    assert.deepEqual(data.autofarmVault, old.autofarmVault)
    assert.deepEqual(data.strategy1, old.strategy1)
    assert.equal(data.registry, 'CREGISTRY')
    assert.equal(data.vault.address, 'CDEPLOY1')
    assert.equal(data.vault.token, 'CASSETTOKEN000000000000000000000000000000000000000000000')
    assert.equal(data.vault.decimals, 7)
    assert.equal(data.vault.shareSymbol, 'vfVLT')
    for (const stale of ['custom', 'admin', 'wasmHash', 'deployTx', 'deployedAt', 'mandateAuthority']) {
      assert.equal(Object.hasOwn(data.vault, stale), false, `stale vault.${stale} carried over`)
    }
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

test('deploy-autofarm replaces changed autofarm/strategy objects whole and records deployer admin and wasm hashes', async () => {
  const fixture = makeFixture()
  try {
    const old = baseDeployments()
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
    assert.equal(data.crossChainRelayer, old.crossChainRelayer)
    assert.deepEqual(data.fundingRouter, old.fundingRouter)
    assert.deepEqual(data.vault, old.vault)
    const admin = 'GADMIN0000000000000000000000000000000000000000000000000'
    assert.equal(data.autofarmVault.address, 'CDEPLOY1')
    assert.equal(data.autofarmVault.admin, admin)
    assert.equal(data.autofarmVault.wasmHash, sha256Hex(WASM_CONTENTS['autofarm_vault.wasm']))
    assert.equal(data.autofarmVault.token, 'CNEWUSDC')
    assert.equal(data.autofarmVault.keeper, 'GNEWKEEPER')
    assert.equal(data.autofarmVault.decimals, 7)
    assert.equal(data.autofarmVault.shareSymbol, 'vfVLT')
    assert.equal(data.autofarmVault.name, 'Vibing Farmer Autofarm')
    assert.deepEqual(data.autofarmVault.strategies, ['CDEPLOY2'])
    for (const stale of ['deployTx', 'deployedAt', 'mandateAuthority', 'custom']) {
      assert.equal(
        Object.hasOwn(data.autofarmVault, stale),
        false,
        `stale autofarmVault.${stale} carried over`
      )
    }
    assert.equal(data.strategy1.address, 'CDEPLOY2')
    assert.equal(data.strategy1.wasmHash, sha256Hex(WASM_CONTENTS['blend_strategy.wasm']))
    assert.equal(data.strategy1.vault, 'CDEPLOY1')
    assert.equal(data.strategy1.pool, 'CNEWPOOL')
    assert.equal(data.strategy1.token, 'CNEWUSDC')
    assert.equal(data.strategy1.blnd, 'CB22KRA3YZVCNCQI64JQ5WE7UY2VAV7WFLK6A2JN3HEX56T2EDAFO7QF')
    assert.equal(data.strategy1.router, 'CCJUD55AG6W5HAI5LRVNKAE5WDP5XGZBUDS5WNTIVDU7O264UZZE7BRD')
    assert.equal(data.strategy1.reserveTokenId, 7)
    for (const stale of ['deployTx', 'deployedAt', 'mandateAuthority', 'custom']) {
      assert.equal(
        Object.hasOwn(data.strategy1, stale),
        false,
        `stale strategy1.${stale} carried over`
      )
    }
    assert.equal(data.keeper, 'GNEWKEEPER')
    assert.equal(
      JSON.stringify({ autofarmVault: data.autofarmVault, strategy1: data.strategy1 }).includes(
        'GOLD'
      ),
      false
    )
    const factsSource = readFileSync(
      path.join(repoRoot, 'frontend', 'src', 'stellar', 'deploymentFacts.js'),
      'utf8'
    )
    assert.match(factsSource, /admin:\s*manifest\.autofarmVault\.admin/)
    const facts = await import(
      `data:text/javascript;base64,${Buffer.from(
        factsSource.replace(
          "import manifest from '../../../deployments/stellar-testnet.json'",
          `const manifest = ${JSON.stringify(data)}`
        )
      ).toString('base64')}`
    )
    assert.equal(facts.VAULT_UPGRADE_SAFETY.admin, admin)
    assert.equal(facts.VAULT_UPGRADE_SAFETY.vault, 'CDEPLOY1')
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
    assert.equal(data.crossChainRelayer, baseDeployments().crossChainRelayer)
    assert.deepEqual(data.sentinel, { keep: true })
    assertAtomicNoTempFiles(fixture)
  } finally {
    cleanup(fixture)
  }
})

test('blend roundtrip smoke targets the live autofarm vault and strategy1', () => {
  const source = readFileSync(
    path.join(repoRoot, 'scripts/soroban/blend-roundtrip-smoke.sh'),
    'utf8'
  )
  assert.match(source, /json\.load\(open\('\$OUT'\)\)\['autofarmVault'\]\['address'\]/)
  assert.match(source, /json\.load\(open\('\$OUT'\)\)\['autofarmVault'\]\['token'\]/)
  assert.match(source, /json\.load\(open\('\$OUT'\)\)\['strategy1'\]\['address'\]/)
  assert.match(source, /json\.load\(open\('\$OUT'\)\)\['strategy1'\]\['pool'\]/)
  assert.doesNotMatch(source, /\['vault'\]/)
})

test('blend roundtrip smoke asserts USDC principal recovery within tolerance', () => {
  const source = readFileSync(
    path.join(repoRoot, 'scripts/soroban/blend-roundtrip-smoke.sh'),
    'utf8'
  )
  assert.match(source, /python3 - "\$USDC0" "\$USDC1"/)
  assert.match(source, /after \+ 2 < before/)
  assert.match(source, /principal not recovered/)
})

test('deploy-seed fails when asset deploy fails and no live asset contract exists', () => {
  const fixture = makeFixture()
  try {
    const before = readDeployments(fixture)
    const result = runBash(fixture, 'scripts/soroban/deploy-seed.sh', [], {
      FAIL_ASSET_DEPLOY: '1',
      FAIL_ASSET_PROBE: '1',
    })
    assert.notEqual(result.status, 0)
    const output = `${result.stdout}\n${result.stderr}`
    assert.match(output, /failed to deploy or reach existing asset/i)
    assert.equal(readLog(fixture).includes('--wasm'), false)
    assert.deepEqual(readDeployments(fixture), before)
    assertAtomicNoTempFiles(fixture)
  } finally {
    cleanup(fixture)
  }
})

test('deploy-seed accepts a preexisting live asset contract when deploy reports already deployed', () => {
  const fixture = makeFixture()
  try {
    const result = runBash(fixture, 'scripts/soroban/deploy-seed.sh', [], {
      FAIL_ASSET_DEPLOY: '1',
    })
    assert.equal(result.status, 0, result.stderr || result.stdout)
    const log = readLog(fixture)
    assert.match(log, /contract invoke .*CASSETTOKEN000000000000000000000000000000000000000000000.* decimals/)
    const data = readDeployments(fixture)
    assert.equal(data.vault.address, 'CDEPLOY1')
    assert.equal(data.vault.token, 'CASSETTOKEN000000000000000000000000000000000000000000000')
    assert.equal(registryAuthorizeLines(log).length, 1)
  } finally {
    cleanup(fixture)
  }
})

test('redeploy rejects unknown phase and invalid --from values instead of exiting 0', () => {
  for (const args of [['bogus'], ['--from=typo'], ['--from=']]) {
    const fixture = makeFixture()
    try {
      const result = runBash(fixture, 'scripts/redeploy-testnet.sh', args, {})
      assert.notEqual(result.status, 0, `${args.join(' ')} must fail`)
      assert.match(`${result.stdout}\n${result.stderr}`, /unknown (?:--from phase|phase)/i)
      assert.equal(readLog(fixture), '')
      assert.deepEqual(readDeployments(fixture), baseDeployments())
    } finally {
      cleanup(fixture)
    }
  }
})

test('upgrade timelock smoke requires the expected multisig rejection text', () => {
  const source = readFileSync(
    path.join(repoRoot, 'scripts/soroban/upgrade-timelock-smoke.sh'),
    'utf8'
  )
  assert.match(source, /ONE_SIG_OUT.*grep -qiE 'TxBadAuth\|insufficient/)
  assert.match(source, /not for insufficient signing weight \(TxBadAuth\)/)
})

test('deploy scripts prefer fresh wasm32v1-none artifacts over stale unknown-target wasm', () => {
  const fixture = makeFixture()
  try {
    const freshDir = path.join(fixture.root, 'soroban', 'target', 'wasm32v1-none', 'release')
    mkdirSync(freshDir, { recursive: true })
    const fresh = {
      'autofarm_vault.wasm': 'fresh-vault-wasm-bytes',
      'blend_strategy.wasm': 'fresh-strategy-wasm-bytes',
      'attestation.wasm': 'fresh-attestation-wasm-bytes',
      'registry.wasm': 'fresh-registry-wasm-bytes',
    }
    for (const [name, content] of Object.entries(fresh)) {
      writeFileSync(path.join(freshDir, name), content)
    }
    const result = runBash(fixture, 'scripts/soroban/deploy-autofarm.sh', [], {
      KEEPER_ADDRESS: 'GKEEPER',
    })
    assert.equal(result.status, 0, result.stderr || result.stdout)
    const log = readLog(fixture)
    assert.match(log, /wasm32v1-none\/release\/autofarm_vault\.wasm/)
    assert.match(log, /wasm32v1-none\/release\/blend_strategy\.wasm/)
    assert.doesNotMatch(log, /wasm32-unknown-unknown\/release\/(?:autofarm_vault|blend_strategy)\.wasm/)
    const data = readDeployments(fixture)
    assert.equal(data.autofarmVault.wasmHash, sha256Hex(fresh['autofarm_vault.wasm']))
    assert.equal(data.strategy1.wasmHash, sha256Hex(fresh['blend_strategy.wasm']))
  } finally {
    cleanup(fixture)
  }
})
