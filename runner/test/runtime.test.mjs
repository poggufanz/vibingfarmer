import { TRACKED_AGENT_WASM_HASHES } from '../../frontend/api/agentCapabilities.js'
import { it, expect, vi } from 'vitest'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { onRequest } from '../../frontend/functions/api/stellar-relay.js'
import { rpc as pagesRpc } from '../../frontend/api/harness/runnerRelay.fixture.js'
import * as sdk from '@stellar/stellar-sdk'
import { createLiveEngine } from '../src/liveEngine.mjs'
import { liveChain } from '../src/liveChain.mjs'
import { createLiveVerifier } from '../../frontend/api/harness/liveVerifier.js'
import { ingestLive } from '../../frontend/api/harness/liveIngest.js'
import { startLive } from '../src/liveRuntime.mjs'
import { executeOwnerAction, encodeField } from '../../frontend/src/stellar/harnessTx.js'
import { DEFAULT_PLAYBOOK as playbook } from '../../frontend/src/strategy/playbookDefaults.js'
import { compilePlaybook } from '../../frontend/src/strategy/playbookCompiler.js'
const { Keypair, StrKey, Networks, TransactionBuilder, Account, xdr, Contract, Address } = sdk
const contract = (i) => StrKey.encodeContract(Buffer.alloc(32, i))
const config = { router: contract(1), guard: contract(2), token: contract(3), vault: contract(4) }
const sponsor = Keypair.random(),
  source = sponsor.publicKey(),
  agent = contract(5)
const env = {
  RUNNER_DB_PATH: ':memory:',
  HARNESS_API_URL: 'http://localhost/api/harness',
  RUNNER_PROXY_KEY: 'fixture',
  RUNNER_SESSION_KEY_ENCRYPTION_KEYS: 'test:' + Buffer.alloc(32, 4).toString('base64'),
  HARNESS_RUNNER_INGEST_SECRET: 'ingest',
  HARNESS_ROUTER: config.router,
  HARNESS_GUARD: config.guard,
  HARNESS_TOKEN: config.token,
  SOROBAN_VAULT_ADDRESS: config.vault,
  RUNNER_SOURCE_ADDRESS: source,
}
function authorize(tx) {
  const [op] = tx.operations
  if (op.auth.length) return tx
  const invocation = (func, children = []) =>
    new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        func.invokeContract()
      ),
      subInvocations: children,
    })
  const args = op.func.invokeContract().args()
  const sub =
    args.length === 6
      ? [
          invocation(
            new Contract(config.vault)
              .call('deposit', args[4], args[5])
              .body()
              .invokeHostFunctionOp()
              .hostFunction()
          ),
        ]
      : []
  const credentials = xdr.SorobanCredentials.sorobanCredentialsAddress(
    new xdr.SorobanAddressCredentials({
      address: Address.fromString(agent).toScAddress(),
      nonce: xdr.Int64.fromString('1'),
      signatureExpirationLedger: 0,
      signature: xdr.ScVal.scvVoid(),
    })
  )
  op.auth.push(
    new xdr.SorobanAuthorizationEntry({ credentials, rootInvocation: invocation(op.func, sub) })
  )
  return tx
}
it('runs after one wallet grant, signs bounded entry and both exit legs and flushes the scheduler outbox', async () => {
  const wallet = Keypair.random(),
    owner = wallet.publicKey(),
    { digest } = await compilePlaybook(playbook)
  const grants = [],
    events = [],
    sent = [],
    errors = []
  let override = {},
    readCount = 0,
    rotation = false,
    utilizationBps = 5100,
    guard = config.guard,
    revoked = false
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')
  const db = new DatabaseSync(':memory:')
  for (const migration of ['0010_vf_cross_rate_limits', '0016_harness_live_grants']) {
    db.exec(
      readFileSync(
        new URL('../../frontend/migrations/' + migration + '.sql', import.meta.url),
        'utf8'
      )
    )
  }
  const pages = {
    STELLAR_NETWORK_ID: 'stellar-testnet',
    STELLAR_NETWORK_PASSPHRASE: Networks.TESTNET,
    STELLAR_RELAYER_SECRET: sponsor.secret(),
    RUNNER_PROXY_KEY: env.RUNNER_PROXY_KEY,
    HARNESS_ROUTER: config.router,
    HARNESS_GUARD: config.guard,
    SOROBAN_ROUTER_ADDRESS: config.router,
    SOROBAN_VAULT_ADDRESS: config.vault,
    SOROBAN_TOKEN_ADDRESS: config.token,

    SOROBAN_RPC_URL: 'https://127.0.0.1:1',
    VF_DB: {
      prepare: (sql) => ({ bind: (...args) => ({ first: () => db.prepare(sql).get(...args) }) }),
    },
  }
  const bumps = [],
    responses = []
  // Exercise the existing dynamic pin, never add a synthetic capability.
  const instance = vi
    .spyOn(pagesRpc.Server.prototype, 'getContractData')
    .mockImplementation(async (id) => {
      expect(id).toBe(agent)
      const executable = () => ({
        switch: () => ({ name: 'contractExecutableWasm' }),
        wasmHash: () => Buffer.from(TRACKED_AGENT_WASM_HASHES[0], 'hex'),
      })
      return {
        val: { contractData: () => ({ val: () => ({ instance: () => ({ executable }) }) }) },
      }
    })
  const network = vi
    .spyOn(pagesRpc.Server.prototype, 'getNetwork')
    .mockResolvedValue({ passphrase: Networks.TESTNET })
  vi.spyOn(pagesRpc.Server.prototype, 'getLatestLedger').mockResolvedValue({ sequence: 100 })
  vi.spyOn(pagesRpc.Server.prototype, 'simulateTransaction').mockResolvedValue({
    transactionData: {},
    result: { retval: xdr.ScVal.scvVoid() },
  })
  const submit = vi
    .spyOn(pagesRpc.Server.prototype, 'sendTransaction')
    .mockImplementation(async (bump) => {
      bumps.push(bump)
      return { status: 'PENDING', hash: bump.hash().toString('hex') }
    })
  const poll = vi
    .spyOn(pagesRpc.Server.prototype, 'getTransaction')
    .mockResolvedValue({ status: 'SUCCESS' })
  const server = {
    getNetwork: async () => ({ passphrase: Networks.TESTNET }),
    getLatestLedger: async () => ({ sequence: 100 }),
    getAccount: async (id) => new Account(id, '1'),
    prepareTransaction: authorize,
    simulateTransaction: async (tx) => {
      const name = tx.operations[0].func.invokeContract().functionName().toString()
      const value = {
        scope_of: {
          owner,
          target: config.vault,
          token: config.token,
          kind: 0,
          revoked,
          expiry: 4000000000n,
        },
        permission_harness: {
          permission_id: Buffer.from('a'.repeat(64), 'hex'),
          paused: false,
          revoked: false,
          owner,
          token: config.token,
          vault: config.vault,
          live_until_ledger: 300,
          harness: {
            guard,
            guardian: owner,
            playbook: Buffer.from(digest, 'hex'),
            max_tranche: 10000n,
            min_tranche: 10n,
          },
          completed_runs: 0,
          entered_in_version: 0n,
          mandate_ceiling: 100000n,
          version_started_at: 0n,
          last_enter_ts: 0n,
        },
        authority: {
          level: 0,
          remaining_in_level: 10000n,
          remaining_in_mandate: 100000n,
          next_enter_ts: 0n,
          paused: false,
          revoked: false,
        },
        balance: 100n,
      }[name]
      if (name === 'permission_harness') {
        Object.assign(value, override)
        if (rotation && ++readCount === 2) value.harness.guard = contract(8)
      }
      return { latestLedger: 100, result: { retval: encodeField(sdk, value) } }
    },
    getTransaction: async () => ({ status: 'SUCCESS', envelopeXdr: bumps.at(-1).toXDR() }),
  }
  let sponsorAddress = source
  const fetchImpl = async (url, opts) => {
    expect(opts.redirect).toBe('error')
    if (url.pathname !== '/api/stellar-relay')
      expect(opts.headers['x-vf-runner-key']).toBeUndefined()
    if (url.pathname.endsWith('/grants')) return Response.json({ grants, sponsor: sponsorAddress })
    const body = JSON.parse(opts.body)
    if (body.items) {
      events.push(...body.items)
      return Response.json({ accepted: body.items.length })
    }
    const tx = TransactionBuilder.fromXDR(body.xdr, Networks.TESTNET)
    sent.push(tx)
    const request = new Request(url, opts)
    request.headers.set('cf-connecting-ip', '192.0.2.1')
    const response = await onRequest({ request, env: pages })
    responses.push([response.status, await response.clone().text()])
    return response
  }
  const runtime = await startLive({
    env,
    logger: { error: (code) => errors.push(code) },
    observe: async () => ({
      utilizationBps,
      oracleDivergenceBps: 20,
      evidenceAgeSeconds: 3,
      ppsChangeBps: 5,
      poolLiquidityUnits: 500000000,
      rpcAvailable: true,
      evidenceAvailable: true,
      news: {
        status: 'known',
        severity: 'none',
        riskType: 'none',
        turbulence: 'calm',
        signals: [],
      },
    }),
    intervals: { entry: 60000, exit: 60000, flush: 60000 },
    server,
    fetchImpl,
    port: 0,
    host: '127.0.0.1',
  })
  try {
    const keys = await (
      await fetch('http://127.0.0.1:' + runtime.http.address().port + '/internal/signers', {
        method: 'POST',
        headers: { 'x-vf-runner-key': 'fixture' },
        body: JSON.stringify({ owner, playbook_digest: digest }),
      })
    ).json()
    const sign = vi.fn((raw) => {
      const tx = TransactionBuilder.fromXDR(raw, Networks.TESTNET)
      tx.sign(wallet)
      return tx.toXDR()
    })
    await executeOwnerAction({
      sdk,
      server: {
        ...server,
        prepareTransaction: async (tx) => tx,
        getTransaction: async () => ({
          status: 'SUCCESS',
          envelopeXdr: sign.mock.results[0].value,
        }),
      },
      sign,
      relay: async ({ xdr }) => ({
        hash: TransactionBuilder.fromXDR(xdr, Networks.TESTNET).hash().toString('hex'),
      }),
      config,
      action: 'grant_h',
      owner,
      keys,
      playbook,
      digest,
      minimum: '10',
      ceiling: '100000',
    })
    db.prepare(
      "INSERT INTO harness_signer_sets VALUES(?,?,?,'rules-only',?,?,'issued','t','t')"
    ).run(keys.signer_set_id, owner, digest, keys.entry_public_key_hex, keys.exit_public_key_hex)
    db.prepare(
      "INSERT INTO harness_grants VALUES(?,?,?,'rules-only',?,?,?,?,?,?,?,'100000','10000',300,?,'active',0,'t','t')"
    ).run(
      'a'.repeat(64),
      owner,
      digest,
      keys.signer_set_id,
      config.router,
      config.guard,
      config.vault,
      config.token,
      agent,
      owner,
      'd'.repeat(64)
    )
    grants.push({
      owner,
      playbook,
      playbook_digest: digest,
      permission_id: 'a'.repeat(64),
      mode: 'rules-only',
      signer_set_id: keys.signer_set_id,
      agent_address: agent,
      guardian_address: owner,
      guard_address: guard,
      router_address: config.router,
      vault_address: config.vault,
      token_address: config.token,
      mandate_ceiling_units: '100000',
      live_until_ledger: 300,
      initial_per_execution_max_units: '10000',
      status: 'active',
    })
    const tick = async (kind) => {
      await runtime.runTickKind(kind)
      await runtime.runFlushOutbox()
    }
    await tick('entry')
    expect(errors).toEqual([])
    expect(responses[0]?.[0], JSON.stringify(responses)).toBe(200)
    expect(events.at(-1), events.at(-1).reason_code).toMatchObject({ status: 'COMMITTED' })
    const d1 = {
      prepare: (sql) => ({
        bind: (...a) => ({
          first: () => db.prepare(sql).get(...a),
          run: () => db.prepare(sql).run(...a),
        }),
      }),
      batch: (stmts) => {
        db.exec('BEGIN')
        try {
          for (const s of stmts) s.run()
          db.exec('COMMIT')
        } catch (e) {
          db.exec('ROLLBACK')
          throw e
        }
      },
    }
    expect((await ingestLive(d1, events)).status).toBe(200)
    const saved = { ...grants[0], configuredGuard: config.guard }
    const rpc = liveChain({ server, source })
    for (const patch of [
      { permission_id: Buffer.alloc(32) },
      { permission_id: undefined },
      { paused: true },
      { revoked: true },
      { mandate_ceiling: 1n },
      { live_until_ledger: 100 },
    ]) {
      override = patch
      await expect(
        rpc.snapshot({ ...saved, live_until_ledger: patch.live_until_ledger ?? 300 })
      ).rejects.toThrow()
    }
    override = {}
    rotation = true
    const observation = {
      utilizationBps,
      oracleDivergenceBps: 20,
      evidenceAgeSeconds: 3,
      ppsChangeBps: 5,
      poolLiquidityUnits: 500000000,
      rpcAvailable: true,
      evidenceAvailable: true,
      news: {
        status: 'known',
        severity: 'none',
        riskType: 'none',
        turbulence: 'calm',
        signals: [],
      },
    }
    expect((await runtime.engine.executeTick(saved, 'rotation', 'entry', observation)).status).toBe(
      'HELD'
    )
    expect(readCount).toBe(2)
    expect(bumps).toHaveLength(1)
    rotation = false
    guard = contract(9)
    grants[0].permission_id = 'b'.repeat(64)
    await tick('entry')
    expect(events.at(-1).status).toBe('HELD')
    utilizationBps = 9900
    grants[0].status = 'paused'
    await tick('exit')
    expect(events.at(-1).status).toBe('COMMITTED')
    expect(sign).toHaveBeenCalledOnce()
    expect(instance).toHaveBeenCalledOnce()
    expect(bumps).toHaveLength(3)
    expect(
      db
        .prepare('SELECT request_count FROM vf_cross_rate_limits')
        .all()
        .map((row) => row.request_count)
    ).toEqual([3, 3])
    expect(
      sent.map((tx) => tx.operations[0].func.invokeContract().functionName().toString())
    ).toEqual(['enter', 'redeem', 'transfer'])
    for (const [i, tx] of sent.entries()) {
      const creds = tx.operations[0].auth[0].credentials().address()
      expect(creds.signatureExpirationLedger()).toBe(120)
      expect(creds.signature().bytes().length).toBe(i ? 65 : 64)
      if (i) expect(creds.signature().bytes()[0]).toBe(1)
    }
    expect(sdk.scValToNative(sent[2].operations[0].func.invokeContract().args()[1])).toBe(owner)
    const inner_hash = bumps[1].innerTransaction.hash().toString('hex'),
      tx_hash = bumps[1].hash().toString('hex')
    const evidence = { status: 'FAILED', ledger: 105, envelopeXdr: bumps[1].toEnvelope() }
    const fake = { getTransaction: vi.fn(async () => evidence) }
    const reader = liveChain({ server: fake, source })
    expect(await reader.confirm({ tx_hash: inner_hash, inner_hash })).toEqual({
      status: 'FAILED',
      ledger: 105,
      tx_hash,
    })
    expect(fake.getTransaction).toHaveBeenCalledWith(inner_hash)
    const verifier = createLiveVerifier(sdk, fake, config)
    const failure = {
      tx_hash,
      inner_hash,
      amount_units: '100',
      failure_ledger: 105,
      tick_kind: 'exit',
    }
    expect(await verifier.failed(saved, failure)).toBe(true)
    evidence.envelopeXdr = bumps[2].toEnvelope()
    await expect(reader.confirm({ tx_hash: inner_hash, inner_hash })).rejects.toThrow()
    await expect(verifier.failed(saved, failure)).rejects.toThrow()
    // Simulate losing the process inside confirmation, then query the actual fee bump.
    const crashDb = new DatabaseSync(':memory:')
    let enterPoll
    const polling = new Promise((resolve) => {
      enterPoll = resolve
    })
    const recoveredChain = {
      ...reader,
      scope: rpc.scope,
      balance: async () => 100n,
      ledger: async () => 100,
      prepare: async () => ({ hash: inner_hash }),
      submit: vi.fn(async () => ({ hash: tx_hash })),
    }
    evidence.envelopeXdr = bumps[1].toEnvelope()
    fake.getTransaction.mockImplementationOnce(() => {
      enterPoll()
      return new Promise(() => {})
    })
    const restart = () => createLiveEngine({ db: crashDb, chain: recoveredChain })
    const run = () =>
      restart().executeTick(saved, 'poll-crash', 'exit', { ...observation, utilizationBps: 9900 })
    const interrupted = run()
    expect(await Promise.race([polling, interrupted])).toBeUndefined()
    fake.getTransaction.mockResolvedValueOnce({ status: 'NOT_FOUND' })
    expect(await run()).toMatchObject({ status: 'UNKNOWN', tx_hash })
    expect(await run()).toMatchObject({ status: 'FAILED', tx_hash, failure_ledger: 105 })
    expect(recoveredChain.submit).toHaveBeenCalledOnce()
    await restart().flush(async (rows) => {
      expect((await ingestLive(d1, rows)).status).toBe(409)
      expect((await ingestLive(d1, rows, verifier.failed)).status).toBe(200)
      return true
    })
    crashDb.close()
    let ip = 2
    async function reject(index, mutate, overrides = {}, headers = {}, expected = 403) {
      const tx = TransactionBuilder.fromXDR(sent[index].toXDR(), Networks.TESTNET)
      const op = tx.operations[0]
      mutate?.(op, op.auth[0].credentials().address(), op.auth[0].rootInvocation())
      const request = new Request('https://local/api/stellar-relay', {
        method: 'POST',
        headers: {
          'cf-connecting-ip': '192.0.2.' + ip++,
          'x-vf-runner-key': 'fixture',
          ...headers,
        },
        body: JSON.stringify({ action: 'submit', xdr: tx.toXDR() }),
      })
      const response = await onRequest({ request, env: { ...pages, ...overrides } })
      expect(response.status).toBe(expected)
      expect(await response.text()).not.toContain('fixture')
    }
    instance.mockRejectedValueOnce(Error('unavailable'))
    await reject(2, null, {}, {}, 400)
    for (const name of [
      'RELAYER_PROXY_KEY',
      'HARNESS_RUNNER_INGEST_SECRET',
      'AGENT_INDEX_INGEST_SECRET',
      'STELLAR_RELAYER_SECRET',
    ])
      await reject(0, null, { [name]: 'fixture' })
    for (const patch of [
      { RUNNER_PROXY_KEY: undefined },
      { STELLAR_NETWORK_ID: 'stellar-mainnet' },
      { STELLAR_NETWORK_PASSPHRASE: Networks.PUBLIC },
      { HARNESS_ROUTER: contract(8) },
    ])
      await reject(0, null, patch)
    for (const headers of [
      { 'x-vf-runner-key': 'wrong' },
      { origin: 'https://foreign.invalid' },
      { referer: 'https://foreign.invalid/foo' },
    ])
      await reject(0, null, {}, headers)
    for (const method of [
      'grant_h',
      'owner_withdraw',
      'set_playbook',
      'pause',
      'unpause',
      'lower',
      'revoke_h',
      'deposit_for_burn',
    ])
      await reject(0, (op) => op.func.invokeContract().functionName(Buffer.from(method)))
    await reject(0, (_, c) => c.signature(xdr.ScVal.scvBytes(Buffer.alloc(64))))
    await reject(0, (_, c) => c.nonce(xdr.Int64.fromString('2')))
    await reject(0, (_, c) => c.signatureExpirationLedger(121))
    await reject(0, (_, c, root) => root.subInvocations([]))
    await reject(
      0,
      (op) => (op.func.invokeContract().args()[5] = sdk.nativeToScVal(1n, { type: 'i128' }))
    )
    await reject(
      0,
      (op) => (op.func.invokeContract().args()[0] = xdr.ScVal.scvBytes(Buffer.alloc(32, 8)))
    )
    await reject(
      0,
      (op) => (op.func.invokeContract().args()[4] = Address.fromString(contract(7)).toScVal())
    )
    await reject(
      2,
      (op) =>
        (op.func.invokeContract().args()[1] = Address.fromString(
          Keypair.random().publicKey()
        ).toScVal())
    )
    await reject(1, (_, c) => (c.signature().bytes()[0] = 0))
    await reject(1, (_, c) =>
      c.signature(
        xdr.ScVal.scvBytes(
          Buffer.concat([
            Buffer.from([1]),
            sent[0].operations[0].auth[0].credentials().address().signature().bytes(),
          ])
        )
      )
    )
    await reject(2, (_, c) => c.signature(xdr.ScVal.scvBytes(Buffer.alloc(65, 1))))
    await reject(
      0,
      (_, c, root) =>
        (root.subInvocations()[0].function().contractFn().args()[1] = sdk.nativeToScVal(2n, {
          type: 'i128',
        }))
    )
    network.mockResolvedValueOnce({ passphrase: Networks.PUBLIC })
    await reject(0)
    db.exec("UPDATE harness_grants SET router_status='paused'")
    await reject(0)
    expect(bumps).toHaveLength(3)
    expect(
      db
        .prepare(
          "SELECT request_count FROM vf_cross_rate_limits WHERE route_bucket LIKE '%global%'"
        )
        .get().request_count
    ).toBe(3)
    // Lose the outer hash. The runner cannot infer a confirmed redeem or send a sweep.
    submit.mockResolvedValueOnce({ status: 'PENDING' })
    const exitEvidence = {
      utilizationBps: 9900,
      oracleDivergenceBps: 20,
      evidenceAgeSeconds: 1,
      rpcAvailable: true,
      evidenceAvailable: true,
    }
    const unknownGrant = { ...grants[0], permission_id: 'a'.repeat(64) }
    const replay = () =>
      runtime.engine.executeTick(unknownGrant, 'missing-hash', 'exit', exitEvidence)
    // Use a new sequence to avoid the relay's in-memory inner hash cache.
    server.getAccount = async (id) => new Account(id, '10')
    expect((await replay()).status).toBe('UNKNOWN')
    expect(responses.at(-1)[0]).toBe(502)
    expect((await replay()).status).toBe('UNKNOWN')
    expect(submit).toHaveBeenCalledTimes(4)
    sponsorAddress = owner
    await tick('entry')
    expect(errors.at(-1)).toBe('LIVE_RECOVERY_FAILED')
    sponsorAddress = source
    server.getAccount = async (id) => new Account(id, '11')
    pages.RUNNER_PROXY_KEY = 'other'
    expect(
      await runtime.engine.executeTick(grants[0], 'denied', 'exit', exitEvidence)
    ).toMatchObject({ status: 'FAILED', reason_code: 'relay_refused' })
    expect(responses.at(-1)[0]).toBe(403)
    expect(submit).toHaveBeenCalledTimes(4)
    pages.RUNNER_PROXY_KEY = env.RUNNER_PROXY_KEY
    poll.mockRejectedValueOnce(Error('lost response'))
    const unknown = await runtime.engine.executeTick(grants[0], 'outer', 'exit', exitEvidence)
    expect(responses.at(-1)[0]).toBe(502)
    expect(unknown).toMatchObject({
      status: 'UNKNOWN',
      tx_hash: bumps.at(-1).hash().toString('hex'),
    })
    expect(unknown.tx_hash).not.toBe(unknown.inner_hash)
    revoked = true
    grants[0].permission_id = 'c'.repeat(64)
    await runtime.runFlushOutbox()
    await tick('exit')
    expect(events.at(-1).reason_code).toBe('agent_revoked')
  } finally {
    runtime.stop()
    db.close()
    vi.restoreAllMocks()
  }
})
