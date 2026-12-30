import { it, expect, vi } from 'vitest'
import { Buffer } from 'node:buffer'
import * as sdk from '@stellar/stellar-sdk'
import { createLiveVerifier } from './liveVerifier.js'
import { executeOwnerAction, encodeField, readOwnerReceipt } from '../../src/stellar/harnessTx.js'
import { RelaySubmissionUnknownError } from '../../src/stellar/relay.js'
import { compilePlaybook } from '../../src/strategy/playbookCompiler.js'
import { DEFAULT_PLAYBOOK as playbook } from '../../src/strategy/playbookDefaults.js'
const { xdr, Keypair, Networks, TransactionBuilder } = sdk
const contract = (n) => sdk.StrKey.encodeContract(Buffer.alloc(32, n))
const config = { router: contract(1), guard: contract(2), vault: contract(3), token: contract(4) }
const agent = contract(5),
  pid = Buffer.alloc(32, 6)
it('checks the actual signed grant invocation, return, event, record and both role bindings', async () => {
  const wallet = Keypair.random(),
    owner = wallet.publicKey(),
    { digest } = await compilePlaybook(playbook)
  const keys = { entry_public_key_hex: 'a'.repeat(64), exit_public_key_hex: 'b'.repeat(64) }
  const request = {
    owner,
    action: 'grant_h',
    keys: {
      entry_pubkey_hex: keys.entry_public_key_hex,
      exit_pubkey_hex: keys.exit_public_key_hex,
    },
    digest,
    playbook,
  }
  const sign = vi.fn((raw) => {
    const tx = TransactionBuilder.fromXDR(raw, Networks.TESTNET)
    tx.sign(wallet)
    return tx.toXDR()
  })
  let tx
  const server = {
    getLatestLedger: async () => ({ sequence: 100 }),
    getAccount: async () => new sdk.Account(owner, '1'),
    prepareTransaction: async (x) => x,
    getTransaction: async () => ({ status: 'SUCCESS', envelopeXdr: tx.toXDR() }),
  }
  const relay = async ({ xdr }) => {
    tx = TransactionBuilder.fromXDR(xdr, Networks.TESTNET)
    return { hash: tx.hash().toString('hex') }
  }
  const hash = await executeOwnerAction({
    sdk,
    server,
    sign,
    relay,
    config,
    action: 'grant_h',
    owner,
    keys,
    playbook,
    digest,
    minimum: '10',
    ceiling: '100000',
    level: 0,
  })
  expect(sign).toHaveBeenCalledTimes(1)
  const [, token, cap, expiry, harness, [init]] = tx.operations[0].func
    .invokeContract()
    .args()
    .map((v) => sdk.scValToNative(v))
  const record = {
    owner,
    token,
    vault: config.vault,
    permission_id: pid,
    mandate_ceiling: cap,
    live_until_ledger: expiry,
    harness,
    paused: false,
    revoked: false,
  }
  const reads = {
    permission_harness: record,
    signer: init.signer,
    exit_signer: init.exit_signer,
    scope_of: {
      ...init,
      owner,
      revoked: false,
      cap_per_period: init.cap,
      per_execution_max: harness.max_tranche,
    },
  }
  const enc = (v) => (typeof v === 'boolean' ? xdr.ScVal.scvBool(v) : encodeField(sdk, v))
  const event = new xdr.ContractEvent({
    ext: new xdr.ExtensionPoint(0),
    contractId: sdk.StrKey.decodeContract(config.router),
    type: xdr.ContractEventType.contract(),
    body: new xdr.ContractEventBody(
      0,
      new xdr.ContractEventV0({
        topics: [xdr.ScVal.scvSymbol('granted_h'), enc(owner), enc(pid)],
        data: enc({
          agents: 1,
          mandate_ceiling: cap,
          live_until_ledger: expiry,
          playbook: harness.playbook,
        }),
      })
    ),
  })
  const result = {
    status: 'SUCCESS',
    ledger: 101,
    applicationOrder: 1,
    envelopeXdr: tx.toEnvelope(),
    returnValue: enc([pid, [agent]]),
    events: { contractEventsXdr: [[event]] },
  }
  server.getTransaction = async () => result
  server.simulateTransaction = async (tx) => ({
    latestLedger: 102,
    result: {
      retval: enc(reads[tx.operations[0].func.invokeContract().functionName().toString()]),
    },
  })
  const verifier = createLiveVerifier(sdk, server, config)
  const verify = () => verifier.verify({ ...request, hash })
  expect(await verify()).toMatchObject({
    permission_id: pid.toString('hex'),
    agent_address: agent,
    initial_per_execution_max_units: '10000',
  })
  reads.exit_signer = init.signer
  await expect(verify()).rejects.toThrow()
  reads.exit_signer = init.exit_signer
  result.events.contractEventsXdr = []
  await expect(verify()).rejects.toThrow()
  result.status = 'PENDING'
  await expect(verify()).rejects.toThrow()
})

it.each(['pause', 'unpause', 'lower', 'set_playbook', 'revoke_h', 'owner_withdraw'])(
  'validates %s via actual SDK envelope and rejects mismatched proof',
  async (action) => {
    const wallet = Keypair.random(),
      owner = wallet.publicKey(),
      { digest } = await compilePlaybook(playbook)
    const grant = {
      permission_id: pid.toString('hex'),
      owner,
      agent_address: agent,
      router_address: config.router,
      guard_address: contract(9),
      guardian_address: Keypair.random().publicKey(),
      token_address: config.token,
      vault_address: config.vault,
      mandate_ceiling_units: '100000',
      initial_per_execution_max_units: '10000',
      live_until_ledger: 200,
    }
    let tx
    const server = {
      getAccount: async () => new sdk.Account(owner, '1'),
      prepareTransaction: async (x) => x,
      getTransaction: async () => ({ status: 'SUCCESS', envelopeXdr: tx.toXDR() }),
    }
    const hash = await executeOwnerAction({
      sdk,
      server,
      sign: async (raw) => {
        tx = TransactionBuilder.fromXDR(raw, Networks.TESTNET)
        tx.sign(wallet)
        return tx.toXDR()
      },
      relay: async () => ({ hash: tx.hash().toString('hex') }),
      config,
      action,
      owner,
      grant: { ...grant, guardian_address: owner },
      playbook,
      digest,
      minimum: '10',
      ceiling: '100000',
      level: 0,
    })
    const enc = (v) => encodeField(sdk, v)
    const harness =
      action === 'set_playbook'
        ? sdk.scValToNative(tx.operations[0].func.invokeContract().args()[1])
        : { guard: config.guard, guardian: owner, playbook: Buffer.from(digest, 'hex') }
    const record = {
      owner,
      token: config.token,
      vault: config.vault,
      permission_id: pid,
      mandate_ceiling: 100000n,
      live_until_ledger: 200,
      harness,
      paused: action === 'pause',
      revoked: action === 'revoke_h',
      max_level_cap: 0,
    }
    const scope = { owner, token: config.token, target: config.vault, revoked: true }
    const name = {
      pause: 'paused_h',
      unpause: 'paused_h',
      lower: 'lowered_h',
      set_playbook: 'playbook_h',
    }[action]
    const data =
      action === 'lower'
        ? { max_level: 0 }
        : action === 'set_playbook'
          ? { playbook: harness.playbook }
          : { paused: record.paused }
    const events = name
      ? [
          new xdr.ContractEvent({
            ext: new xdr.ExtensionPoint(0),
            contractId: sdk.StrKey.decodeContract(config.router),
            type: xdr.ContractEventType.contract(),
            body: new xdr.ContractEventBody(
              0,
              new xdr.ContractEventV0({
                topics: [xdr.ScVal.scvSymbol(name), enc(pid)],
                data: enc(data),
              })
            ),
          }),
        ]
      : []
    const swept = (1n << 127n) - 1n
    const result = {
      status: 'SUCCESS',
      ledger: 101,
      applicationOrder: 1,
      envelopeXdr: tx.toEnvelope(),
      returnValue: action === 'owner_withdraw' ? enc(swept) : undefined,
      events: { contractEventsXdr: [events] },
    }
    server.getTransaction = async () => result
    server.simulateTransaction = async (tx) => ({
      latestLedger: 102,
      result: {
        retval: enc(
          tx.operations[0].func.invokeContract().functionName().toString() === 'scope_of'
            ? scope
            : record
        ),
      },
    })
    const verifier = createLiveVerifier(sdk, server, config)
    const verify = () => verifier.verify({ action, owner, grant, hash, playbook, digest, level: 0 })
    expect(await verify()).toMatchObject({
      permission_id: grant.permission_id,
      status:
        action === 'owner_withdraw' || record.revoked
          ? 'revoked'
          : record.paused
            ? 'paused'
            : 'active',
    })
    if (action === 'owner_withdraw') {
      expect(await verify()).toMatchObject({ swept_amount_units: String(swept) })
      for (const returnValue of [
        undefined,
        xdr.ScVal.scvVoid(),
        enc(0n),
        enc(-1n),
        enc(1),
        sdk.nativeToScVal(1n, { type: 'u128' }),
      ]) {
        result.returnValue = returnValue
        await expect(verify()).rejects.toThrow()
      }
      result.returnValue = enc(swept)
    }
    if (action === 'owner_withdraw') scope.revoked = false
    else if (action === 'revoke_h') record.revoked = false
    else events.pop()
    await expect(verify()).rejects.toThrow()
  }
)
it('cancels the wallet prompt if a verified playbook changes during transaction preparation', async () => {
  const owner = Keypair.random().publicKey()
  const { digest } = await compilePlaybook(playbook)
  const controller = new AbortController()
  const sign = vi.fn()
  const relay = vi.fn()
  const server = {
    getAccount: async () => new sdk.Account(owner, '1'),
    prepareTransaction: async (tx) => {
      controller.abort()
      return tx
    },
  }
  await expect(
    executeOwnerAction({
      sdk,
      config,
      owner,
      sign,
      relay,
      server,
      digest,
      playbook,
      action: 'set_playbook',
      signal: controller.signal,
      grant: { permission_id: pid.toString('hex'), initial_per_execution_max_units: '10000' },
      ceiling: '100000',
      minimum: '10',
    })
  ).rejects.toThrow(/abort/i)
  expect(sign).not.toHaveBeenCalled()
  expect(relay).not.toHaveBeenCalled()
})

it.each([true, false])(
  'correlates the signed withdrawal with fee bump, matching inner %s',
  async (match) => {
    const wallet = Keypair.random(),
      owner = wallet.publicKey(),
      sponsor = Keypair.random()
    let bump
    const server = {
      getAccount: async () => new sdk.Account(owner, '1'),
      prepareTransaction: async (t) => t,
      getTransaction: async () => ({ status: 'SUCCESS', envelopeXdr: bump.toEnvelope() }),
    }
    const sign = (raw) => {
      const t = TransactionBuilder.fromXDR(raw, Networks.TESTNET)
      t.sign(wallet)
      return t.toXDR()
    }
    const relay = async ({ xdr }) => {
      const other = new TransactionBuilder(new sdk.Account(owner, '1'), {
        networkPassphrase: Networks.TESTNET,
        fee: '100',
      })
        .addOperation(
          new sdk.Contract(config.router).call(
            'pause',
            encodeField(sdk, pid),
            encodeField(sdk, owner)
          )
        )
        .setTimeout(60)
        .build()
      other.sign(wallet)
      bump = TransactionBuilder.buildFeeBumpTransaction(
        sponsor,
        '200',
        match ? TransactionBuilder.fromXDR(xdr, Networks.TESTNET) : other,
        Networks.TESTNET
      )
      bump.sign(sponsor)
      return { hash: bump.hash().toString('hex') }
    }
    const result = executeOwnerAction({
      action: 'owner_withdraw',
      sdk,
      config,
      server,
      sign,
      relay,
      owner,
      grant: { permission_id: pid.toString('hex'), agent_address: agent },
    })
    if (match) await expect(result).resolves.toMatch(/^[a-f0-9]{64}$/)
    else await expect(result).rejects.toThrow('receipt mismatch')
  }
)

it.each(['poll failed', 'poll timeout', 'relay unknown', 'bad hash', 'failed transaction'])(
  'keeps a verifiable withdrawal receipt only for ambiguous outcomes: %s',
  async (scenario) => {
    const wallet = Keypair.random()
    const owner = wallet.publicKey()
    const sponsor = Keypair.random()
    const onWithdrawalPending = vi.fn()
    const sign = vi.fn((raw) => {
      const tx = TransactionBuilder.fromXDR(raw, Networks.TESTNET)
      tx.sign(wallet)
      return tx.toXDR()
    })
    let bump, hash, innerHash
    const relay = vi.fn(async ({ xdr }) => {
      const tx = TransactionBuilder.fromXDR(xdr, Networks.TESTNET)
      innerHash = tx.hash().toString('hex')
      bump = TransactionBuilder.buildFeeBumpTransaction(sponsor, '200', tx, Networks.TESTNET)
      bump.sign(sponsor)
      hash = bump.hash().toString('hex')
      if (scenario === 'relay unknown' || scenario === 'bad hash')
        throw new RelaySubmissionUnknownError('unconfirmed', {
          hash: scenario === 'bad hash' ? 'invalid' : hash,
          status: 'PENDING',
        })
      return { hash }
    })
    const server = {
      getAccount: async () => new sdk.Account(owner, '1'),
      prepareTransaction: async (tx) => tx,
      getTransaction: vi.fn(async () => {
        if (scenario === 'poll failed') throw new Error('unavailable')
        return scenario === 'failed transaction'
          ? { status: 'FAILED', envelopeXdr: bump.toEnvelope() }
          : { status: 'NOT_FOUND' }
      }),
    }
    if (scenario === 'poll timeout') vi.useFakeTimers()
    try {
      const failure = expect(
        executeOwnerAction({
          action: 'owner_withdraw',
          sdk,
          config,
          server,
          sign,
          relay,
          owner,
          onWithdrawalPending,
          grant: { permission_id: pid.toString('hex'), agent_address: agent },
        })
      ).rejects.toThrow()
      if (scenario === 'poll timeout') await vi.runAllTimersAsync()
      await failure
    } finally {
      if (scenario === 'poll timeout') vi.useRealTimers()
    }
    if (scenario === 'bad hash') {
      expect(onWithdrawalPending).toHaveBeenCalledOnce()
      expect(onWithdrawalPending).toHaveBeenCalledWith(
        expect.objectContaining({ hash: null, innerHash, xdr: expect.any(String) })
      )
      expect(server.getTransaction).not.toHaveBeenCalled()
      return
    }
    expect(onWithdrawalPending).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ hash: null, innerHash, xdr: expect.any(String) })
    )
    if (scenario === 'failed transaction') {
      expect(onWithdrawalPending).toHaveBeenLastCalledWith(null)
      return
    }
    expect(onWithdrawalPending).toHaveBeenCalledTimes(2)
    expect(onWithdrawalPending).toHaveBeenLastCalledWith(
      expect.objectContaining({ hash, innerHash, xdr: expect.any(String) })
    )
    if (scenario === 'relay unknown') expect(server.getTransaction).not.toHaveBeenCalled()
    else
      expect(onWithdrawalPending.mock.invocationCallOrder[0]).toBeLessThan(
        server.getTransaction.mock.invocationCallOrder[0]
      )
    if (scenario === 'poll timeout') expect(server.getTransaction).toHaveBeenCalledTimes(10)
    server.getTransaction.mockResolvedValue({ status: 'SUCCESS', envelopeXdr: bump.toEnvelope() })
    const retry = { sdk, server, ...onWithdrawalPending.mock.calls.at(-1)[0] }
    await expect(readOwnerReceipt({ ...retry, innerHash: 'a'.repeat(64) })).resolves.toBe(
      'MISMATCH'
    )
    await expect(readOwnerReceipt({ ...retry, hash: 'e'.repeat(64) })).resolves.toBe('MISMATCH')
    await expect(readOwnerReceipt(retry)).resolves.toBe('SUCCESS')
    expect(sign).toHaveBeenCalledOnce()
    expect(relay).toHaveBeenCalledOnce()
  }
)
