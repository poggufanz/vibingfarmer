import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  sign as signP256,
  verify as verifyP256,
} from 'node:crypto'
import * as realSdk from '@stellar/stellar-sdk'
import stellarDeployment from '../../deployments/stellar-testnet.json'
import {
  feeBumpAndSubmit,
  loadStellarRelayConfig,
  RelayError,
  RelaySponsorLimitError,
  STELLAR_RELAY_FACTS,
  _clearSeen,
  assertRelayableTransaction,
  checkSponsorGlobalLimit,
  STELLAR_RELAY_PER_IP_BUCKET,
  STELLAR_RELAY_PER_IP_MAX,
  STELLAR_RELAY_PER_IP_WINDOW_MS,
  STELLAR_RELAY_GLOBAL_BUCKET,
  STELLAR_RELAY_GLOBAL_KEY,
  STELLAR_RELAY_GLOBAL_MAX,
  STELLAR_RELAY_GLOBAL_WINDOW_MS,
} from './stellar-relay.js'
import * as relayApi from './stellar-relay.js'
import { submitViaRelay as submitViaRelayClient } from '../src/stellar/relay.js'

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')
const CROSS_MIGRATION = readFileSync(
  new URL('../migrations/0010_vf_cross_rate_limits.sql', import.meta.url),
  'utf8'
)

const PASS = 'Test SDF Network ; September 2015'
const SECRET = 'SABCD' // never parsed — Keypair.fromSecret is faked below
const RELAYER_SOURCE = 'GBVJ34MT4GDKZJGILI6DRYGD75ZNUBJGGZIDUV7IPFNVVDWGE5GBLV3X'
const OTHER_SOURCE = 'GCIOUP4UJAAFDBJNP5DY5CFJHBLEKGLHZ5E2AYRIIQ5VOZFVSTPRYHNS'
const OUTER_HASH = 'ab'.repeat(32)

const VAULT = 'CCTGGJVVY45DYDDXM3XBFEJ2OT2J2ZT6HIXZEQKXU7Z53TH3YSZJC3PF'
const TOKEN = 'CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU'
const ROUTER = 'CROUTER'
const ROUTER_V1 = 'CROUTERV1'
const ROUTER_V2 = 'CROUTERV2'
const EXIT_ROUTER = 'CEXITROUTER'
const MESSENGER = 'CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP'
const AGENT_HASH = 'd61ceaaaf5a3fd9fd25987eba0f843ccb79880f3eaa137e066b5f63ab9eaa2ba'
const SAK_WASM = 'a12e8fa9621efd20315753bd4007d974390e31fbcb4a7ddc4dd0a0dec728bf2e'
const REAL_AGENT = 'CCY452UMBSDG4VHHECJAW3T5Q5BUK5NJUK22IDI2MQBHAZLTIM256UAC'
const CURRENT_AGENT_HASH = '1fdbe175ddeb6d237a178c3c117b4e6c168122eec7d94f06a4b27ee4026efbe1'

// ── fake op/tx fixtures — mirror the shape TransactionBuilder.fromXDR hands back ──

// Positional arg markers, decoded by the fake `scValToNative` below. `{__vec:[...]}` decodes
// recursively so a router.grant's budgets/agents Vec args can hold nested marker objects too.
function nativeOf(v) {
  if (v && typeof v === 'object') {
    if ('__addr' in v) return v.__addr
    if ('__amount' in v) return v.__amount
    if ('__u32' in v) return v.__u32
    if ('__bytes' in v) return v.__bytes
    if ('__vec' in v) return v.__vec.map(nativeOf)
  }
  return v
}

function invokeOp(contractStr, fnStr, args = []) {
  return {
    type: 'invokeHostFunction',
    func: {
      switch: () => ({ name: 'hostFunctionTypeInvokeContract' }),
      invokeContract: () => ({
        contractAddress: () => ({ __sc: contractStr }),
        functionName: () => fnStr, // ScSymbol stringifies to the symbol
        args: () => args,
      }),
    },
  }
}
function depositTx(contractStr, fnStr, args = []) {
  return { operations: [invokeOp(contractStr, fnStr, args)] }
}

// Fake sdk: real code only needs Address.fromScAddress (the op's contract) and scValToNative
// (every arg) — assertRelayableTransaction never calls Address.fromScVal directly anymore.
const sdkAddr = {
  Address: { fromScAddress: (sc) => ({ toString: () => sc.__sc }) },
  scValToNative: nativeOf,
}

function deployTx(hashHex, execKind = 'contractExecutableWasm') {
  return {
    operations: [
      {
        type: 'invokeHostFunction',
        func: {
          switch: () => ({ name: 'hostFunctionTypeCreateContractV2' }),
          createContractV2: () => ({
            executable: () => ({
              switch: () => ({ name: execKind }),
              wasmHash: () => Buffer.from(hashHex, 'hex'),
            }),
          }),
        },
      },
    ],
  }
}

// ─────────────────────────── feeBumpAndSubmit (fee-bump mechanics) ───────────────────────────

// Fake SDK. fromXDR returns a fake inner Transaction carrying ONE allowlisted vault-deposit op
// (so assertRelayableTransaction — always consulted now, no vaultAddr-empty bypass — passes and
// these tests stay focused on fee-bump/sign/poll mechanics). instanceof FeeBumpTransaction is
// used to reject an already-bumped tx.
class FakeFeeBump {}
function makeSdk({
  innerFee = '100000',
  innerHashHex = 'aa',
  alreadyBumped = false,
  innerSource = RELAYER_SOURCE,
} = {}) {
  const signSpy = vi.fn()
  const innerSignSpy = vi.fn()
  const builtFeeBump = { sign: signSpy }
  const buildFeeBumpTransaction = vi.fn(() => builtFeeBump)
  const inner = alreadyBumped
    ? new FakeFeeBump()
    : {
        fee: innerFee,
        source: innerSource,
        operations: [invokeOp(VAULT, 'deposit')],
        hash: () => Buffer.from(innerHashHex, 'hex'),
        sign: innerSignSpy,
      }
  return {
    sdk: {
      TransactionBuilder: { fromXDR: vi.fn(() => inner), buildFeeBumpTransaction },
      FeeBumpTransaction: FakeFeeBump,
      Keypair: { fromSecret: () => ({ publicKey: () => RELAYER_SOURCE }) },
      Address: sdkAddr.Address,
      scValToNative: nativeOf,
      rpc: {
        Api: {
          isSimulationSuccess: (value) => Boolean(value && 'transactionData' in value),
        },
      },
    },
    signSpy,
    innerSignSpy,
    buildFeeBumpTransaction,
    builtFeeBump,
  }
}
function makeRpc({ sendStatus = 'PENDING', getStatuses = ['SUCCESS'] } = {}) {
  const queue = [...getStatuses]
  return {
    sendTransaction: vi.fn(async () => ({ status: sendStatus, hash: OUTER_HASH })),
    simulateTransaction: vi.fn(async () => ({
      transactionData: {},
      result: { retval: {} },
    })),
    getTransaction: vi.fn(async () => ({ status: queue.shift() ?? 'NOT_FOUND' })),
  }
}

describe('feeBumpAndSubmit', () => {
  beforeEach(() => _clearSeen())
  afterEach(() => vi.unstubAllGlobals())

  it('fee-bumps, signs with the relayer key, submits, polls to SUCCESS', async () => {
    const { sdk, signSpy, buildFeeBumpTransaction } = makeSdk({ innerHashHex: '11' })
    const rpc = makeRpc({ getStatuses: ['NOT_FOUND', 'SUCCESS'] })
    const out = await feeBumpAndSubmit({
      xdr: 'INNERXDR',
      secret: SECRET,
      passphrase: PASS,
      vaultAddr: VAULT,
      sdk,
      rpcServer: rpc,
    })
    expect(out).toEqual({ hash: OUTER_HASH, status: 'SUCCESS', relayer: RELAYER_SOURCE })
    expect(relayApi.relayResultHttpResponse(out)).toEqual({ status: 200, body: out })
    expect(buildFeeBumpTransaction).toHaveBeenCalledOnce()
    expect(signSpy).toHaveBeenCalledOnce()
    expect(rpc.sendTransaction).toHaveBeenCalledOnce()
  })

  it('signs the inner tx when the relayer is its source (agent-deposit path), then fee-bumps', async () => {
    const { sdk, innerSignSpy, signSpy, buildFeeBumpTransaction } = makeSdk({
      innerHashHex: '55',
      innerSource: RELAYER_SOURCE,
    })
    const rpc = makeRpc({ getStatuses: ['SUCCESS'] })
    const out = await feeBumpAndSubmit({
      xdr: 'INNERXDR',
      secret: SECRET,
      passphrase: PASS,
      vaultAddr: VAULT,
      sdk,
      rpcServer: rpc,
    })
    expect(out.status).toBe('SUCCESS')
    expect(innerSignSpy).toHaveBeenCalledOnce() // the new branch: relayer signs the inner tx
    expect(signSpy).toHaveBeenCalledOnce() // still fee-bumped + signed
    expect(buildFeeBumpTransaction).toHaveBeenCalledOnce()
  })

  it('enforces the signed inner transaction before constructing or sending the fee bump', async () => {
    const { sdk, innerSignSpy, buildFeeBumpTransaction, builtFeeBump } = makeSdk({
      innerHashHex: '57',
      innerSource: RELAYER_SOURCE,
    })
    const rpc = makeRpc({ getStatuses: ['SUCCESS'] })
    const order = []
    innerSignSpy.mockImplementation(() => order.push('inner-sign'))
    rpc.simulateTransaction.mockImplementation(async () => {
      expect(innerSignSpy).toHaveBeenCalledOnce()
      expect(buildFeeBumpTransaction).not.toHaveBeenCalled()
      order.push('enforcing-simulation')
      return { transactionData: {}, result: { retval: {} } }
    })
    buildFeeBumpTransaction.mockImplementation(() => {
      order.push('build-fee-bump')
      return builtFeeBump
    })
    rpc.sendTransaction.mockImplementation(async () => {
      order.push('submit-fee-bump')
      return { status: 'PENDING', hash: OUTER_HASH }
    })

    await feeBumpAndSubmit({
      xdr: 'INNERXDR',
      secret: SECRET,
      passphrase: PASS,
      vaultAddr: VAULT,
      sdk,
      rpcServer: rpc,
    })

    expect(order).toEqual([
      'inner-sign',
      'enforcing-simulation',
      'build-fee-bump',
      'submit-fee-bump',
    ])
  })

  it('checks beforeSubmit after simulation succeeds and right before building/signing/submitting the fee bump', async () => {
    const { sdk, innerSignSpy, signSpy, buildFeeBumpTransaction, builtFeeBump } = makeSdk({
      innerHashHex: '54',
      innerSource: RELAYER_SOURCE,
    })
    const rpc = makeRpc({ getStatuses: ['SUCCESS'] })
    const order = []
    innerSignSpy.mockImplementation(() => order.push('inner-sign'))
    rpc.simulateTransaction.mockImplementation(async () => {
      order.push('simulate')
      return { transactionData: {}, result: { retval: {} } }
    })
    const beforeSubmit = vi.fn(async () => {
      order.push('before-submit')
      return true
    })
    buildFeeBumpTransaction.mockImplementation(() => {
      order.push('build-fee-bump')
      return builtFeeBump
    })
    signSpy.mockImplementation(() => order.push('sign-fee-bump'))
    rpc.sendTransaction.mockImplementation(async () => {
      order.push('submit-fee-bump')
      return { status: 'PENDING', hash: OUTER_HASH }
    })

    await feeBumpAndSubmit({
      xdr: 'INNERXDR',
      secret: SECRET,
      passphrase: PASS,
      vaultAddr: VAULT,
      sdk,
      rpcServer: rpc,
      beforeSubmit,
    })

    expect(order).toEqual([
      'inner-sign',
      'simulate',
      'before-submit',
      'build-fee-bump',
      'sign-fee-bump',
      'submit-fee-bump',
    ])
  })

  it('does not call beforeSubmit when enforcing simulation fails', async () => {
    const { sdk, buildFeeBumpTransaction } = makeSdk({
      innerHashHex: '53',
      innerSource: RELAYER_SOURCE,
    })
    const rpc = makeRpc()
    rpc.simulateTransaction.mockResolvedValue({ error: 'auth failed' })
    const beforeSubmit = vi.fn(async () => true)

    await expect(
      feeBumpAndSubmit({
        xdr: 'INNERXDR',
        secret: SECRET,
        passphrase: PASS,
        vaultAddr: VAULT,
        sdk,
        rpcServer: rpc,
        beforeSubmit,
      })
    ).rejects.toThrow('RPC enforcing simulation rejected the signed transaction')
    expect(rpc.simulateTransaction).toHaveBeenCalledOnce()
    expect(beforeSubmit).not.toHaveBeenCalled()
    expect(buildFeeBumpTransaction).not.toHaveBeenCalled()
    expect(rpc.sendTransaction).not.toHaveBeenCalled()
  })

  it('rejects with RelaySponsorLimitError before building/signing/submitting when beforeSubmit returns false', async () => {
    const { sdk, signSpy, buildFeeBumpTransaction } = makeSdk({
      innerHashHex: '52',
      innerSource: RELAYER_SOURCE,
    })
    const rpc = makeRpc()
    const beforeSubmit = vi.fn(async () => false)

    await expect(
      feeBumpAndSubmit({
        xdr: 'INNERXDR',
        secret: SECRET,
        passphrase: PASS,
        vaultAddr: VAULT,
        sdk,
        rpcServer: rpc,
        beforeSubmit,
      })
    ).rejects.toBeInstanceOf(RelaySponsorLimitError)
    expect(rpc.simulateTransaction).toHaveBeenCalledOnce()
    expect(beforeSubmit).toHaveBeenCalledOnce()
    expect(buildFeeBumpTransaction).not.toHaveBeenCalled()
    expect(signSpy).not.toHaveBeenCalled()
    expect(rpc.sendTransaction).not.toHaveBeenCalled()
  })

  it('fails closed when enforcing simulation rejects the signed inner transaction', async () => {
    const { sdk, buildFeeBumpTransaction } = makeSdk({
      innerHashHex: '58',
      innerSource: RELAYER_SOURCE,
    })
    const rpc = makeRpc()
    rpc.simulateTransaction.mockResolvedValue({ error: 'auth failed' })

    await expect(
      feeBumpAndSubmit({
        xdr: 'INNERXDR',
        secret: SECRET,
        passphrase: PASS,
        vaultAddr: VAULT,
        sdk,
        rpcServer: rpc,
      })
    ).rejects.toThrow('RPC enforcing simulation rejected the signed transaction')
    expect(buildFeeBumpTransaction).not.toHaveBeenCalled()
    expect(rpc.sendTransaction).not.toHaveBeenCalled()
  })

  it.each([
    ['an empty object', {}],
    ['success-shaped data without a result payload', { transactionData: {} }],
    ['a malformed result payload', { transactionData: {}, result: {} }],
  ])('fails closed on %s before constructing a fee bump', async (_label, simulation) => {
    const { sdk, buildFeeBumpTransaction } = makeSdk({ innerHashHex: '59' })
    const rpc = makeRpc()
    rpc.simulateTransaction.mockResolvedValue(simulation)
    await expect(
      feeBumpAndSubmit({
        xdr: 'INNERXDR',
        secret: SECRET,
        passphrase: PASS,
        vaultAddr: VAULT,
        sdk,
        rpcServer: rpc,
      })
    ).rejects.toThrow(/simulation/i)
    expect(buildFeeBumpTransaction).not.toHaveBeenCalled()
    expect(rpc.sendTransaction).not.toHaveBeenCalled()
  })

  it('rejects an unproven non-relayer source before simulation or fee-bump construction', async () => {
    const { sdk, innerSignSpy } = makeSdk({ innerHashHex: '56', innerSource: OTHER_SOURCE })
    const rpc = makeRpc({ getStatuses: ['SUCCESS'] })
    await expect(
      feeBumpAndSubmit({
        xdr: 'INNERXDR',
        secret: SECRET,
        passphrase: PASS,
        vaultAddr: VAULT,
        sdk,
        rpcServer: rpc,
      })
    ).rejects.toThrow(/source|authorization|account/i)
    expect(innerSignSpy).not.toHaveBeenCalled()
    expect(rpc.simulateTransaction).not.toHaveBeenCalled()
  })

  it('rejects an already-fee-bumped inner tx (the relay must be the fee source)', async () => {
    const { sdk } = makeSdk({ alreadyBumped: true })
    const rpc = makeRpc()
    await expect(
      feeBumpAndSubmit({
        xdr: 'X',
        secret: SECRET,
        passphrase: PASS,
        vaultAddr: VAULT,
        sdk,
        rpcServer: rpc,
      })
    ).rejects.toBeInstanceOf(RelayError)
    expect(rpc.sendTransaction).not.toHaveBeenCalled()
  })

  it('throws when the RPC rejects the submission (status ERROR)', async () => {
    const { sdk } = makeSdk({ innerHashHex: '22' })
    const rpc = makeRpc({ sendStatus: 'ERROR' })
    await expect(
      feeBumpAndSubmit({
        xdr: 'X',
        secret: SECRET,
        passphrase: PASS,
        vaultAddr: VAULT,
        sdk,
        rpcServer: rpc,
      })
    ).rejects.toBeInstanceOf(RelayError)
  })

  it('short-circuits a replayed inner tx without re-broadcasting (same inner hash)', async () => {
    const a = makeSdk({ innerHashHex: '33' })
    const rpcA = makeRpc({ getStatuses: ['SUCCESS'] })
    await feeBumpAndSubmit({
      xdr: 'X',
      secret: SECRET,
      passphrase: PASS,
      vaultAddr: VAULT,
      sdk: a.sdk,
      rpcServer: rpcA,
    })
    const b = makeSdk({ innerHashHex: '33' }) // same inner hash → duplicate
    const rpcB = makeRpc({ getStatuses: ['SUCCESS'] })
    const out = await feeBumpAndSubmit({
      xdr: 'X',
      secret: SECRET,
      passphrase: PASS,
      vaultAddr: VAULT,
      sdk: b.sdk,
      rpcServer: rpcB,
    })
    expect(out).toEqual({
      hash: OUTER_HASH,
      status: 'SUCCESS',
      relayer: RELAYER_SOURCE,
      duplicate: true,
    })
    expect(rpcB.sendTransaction).not.toHaveBeenCalled()
  })

  it.each([
    ['PENDING', [], '34'],
    ['FAILED', ['FAILED'], '35'],
  ])(
    'preserves cached %s when an identical inner transaction is seen again',
    async (status, getStatuses, innerHashHex) => {
      const firstSdk = makeSdk({ innerHashHex })
      const firstRpc = makeRpc({ getStatuses })
      await expect(
        feeBumpAndSubmit({
          xdr: 'X',
          secret: SECRET,
          passphrase: PASS,
          vaultAddr: VAULT,
          sdk: firstSdk.sdk,
          rpcServer: firstRpc,
          pollTries: status === 'PENDING' ? 1 : 10,
          pollIntervalMs: 0,
        })
      ).resolves.toMatchObject({ hash: OUTER_HASH, status })

      const duplicateSdk = makeSdk({ innerHashHex })
      const duplicateRpc = makeRpc()
      const cached = await feeBumpAndSubmit({
        xdr: 'X',
        secret: SECRET,
        passphrase: PASS,
        vaultAddr: VAULT,
        sdk: duplicateSdk.sdk,
        rpcServer: duplicateRpc,
      })
      expect(cached).toEqual({
        hash: OUTER_HASH,
        status,
        relayer: RELAYER_SOURCE,
        duplicate: true,
      })
      const response = relayApi.relayResultHttpResponse(cached)
      expect(response.status).toBe(status === 'PENDING' ? 502 : 200)
      expect(response.body).toMatchObject(
        status === 'PENDING'
          ? { submission: 'unknown', hash: OUTER_HASH, status, duplicate: true }
          : cached
      )
      expect(duplicateRpc.sendTransaction).not.toHaveBeenCalled()
    }
  )

  it('classifies a malformed resolved result as unknown while retaining its evidence', () => {
    expect(
      relayApi.relayResultHttpResponse({ status: 'SUCCESS', relayer: RELAYER_SOURCE })
    ).toEqual({
      status: 502,
      body: {
        status: 'SUCCESS',
        relayer: RELAYER_SOURCE,
        code: 'VF_SUBMISSION_UNKNOWN',
        error: 'Stellar relay submission outcome is unknown',
        submission: 'unknown',
      },
    })
  })

  it('maps pre-submit RelayError refusals to a safe 400 response', () => {
    const response = relayApi.relayRefusalHttpResponse(
      new relayApi.RelayError('T16_SECRET_INTERNAL_DETAIL')
    )
    expect(response).toEqual({
      status: 400,
      body: {
        code: 'VF_RELAY_REFUSED',
        error: 'Stellar relay refused the transaction',
      },
    })
    expect(JSON.stringify(response)).not.toContain('T16_SECRET')
  })

  it('does not expose provider text or arbitrary result fields in unknown responses', () => {
    const poison = 'T16_PROVIDER_SECRET_RPC_BODY_COOKIE'
    const response = relayApi.relayUnknownHttpResponse(
      new relayApi.RelaySubmissionUnknownError(poison, {
        result: {
          hash: OUTER_HASH,
          status: 'PENDING',
          relayer: RELAYER_SOURCE,
          error: poison,
          details: poison,
        },
      })
    )

    expect(JSON.stringify(response)).not.toContain(poison)
    expect(response.body).toMatchObject({
      code: 'VF_SUBMISSION_UNKNOWN',
      submission: 'unknown',
      hash: OUTER_HASH,
      status: 'PENDING',
    })
    expect(response.body.error).toBe('Stellar relay submission outcome is unknown')
  })

  it('does not classify a noncanonical provider hash as terminal success', () => {
    for (const hash of [
      'T16_PROVIDER_SECRET_HASH_BODY',
      `0x${OUTER_HASH}`,
      OUTER_HASH.toUpperCase(),
    ]) {
      const response = relayApi.relayResultHttpResponse({ hash, status: 'SUCCESS' })
      expect(response.status).toBe(502)
      expect(JSON.stringify(response)).not.toContain(hash)
      expect(response.body).toMatchObject({ code: 'VF_SUBMISSION_UNKNOWN', submission: 'unknown' })
    }
  })

  it('returns a structured 409 unknown for an identical inner transaction already in flight', async () => {
    let releasePoll
    const firstSdk = makeSdk({ innerHashHex: '36' })
    const firstRpc = makeRpc()
    firstRpc.getTransaction.mockImplementation(
      () =>
        new Promise((resolve) => {
          releasePoll = resolve
        })
    )
    const first = feeBumpAndSubmit({
      xdr: 'X',
      secret: SECRET,
      passphrase: PASS,
      vaultAddr: VAULT,
      sdk: firstSdk.sdk,
      rpcServer: firstRpc,
      pollIntervalMs: 0,
    })
    await vi.waitFor(() => expect(firstRpc.getTransaction).toHaveBeenCalledOnce())

    const duplicateSdk = makeSdk({ innerHashHex: '36' })
    const duplicateRpc = makeRpc()
    let inFlightError
    try {
      await feeBumpAndSubmit({
        xdr: 'X',
        secret: SECRET,
        passphrase: PASS,
        vaultAddr: VAULT,
        sdk: duplicateSdk.sdk,
        rpcServer: duplicateRpc,
      })
    } catch (error) {
      inFlightError = error
    }
    expect(inFlightError).toMatchObject({
      name: 'RelaySubmissionUnknownError',
      code: 'VF_SUBMISSION_UNKNOWN',
      httpStatus: 409,
      result: { hash: OUTER_HASH, status: 'PENDING', relayer: RELAYER_SOURCE },
    })
    expect(relayApi.relayUnknownHttpResponse(inFlightError)).toEqual({
      status: 409,
      body: {
        code: 'VF_SUBMISSION_UNKNOWN',
        error: 'Stellar relay submission outcome is unknown',
        submission: 'unknown',
        hash: OUTER_HASH,
        status: 'PENDING',
        relayer: RELAYER_SOURCE,
      },
    })
    expect(duplicateRpc.sendTransaction).not.toHaveBeenCalled()

    releasePoll({ status: 'SUCCESS' })
    await expect(first).resolves.toMatchObject({ status: 'SUCCESS' })
  })

  it('turns a post-send poll exception into a hash-preserving API 502 and client unknown', async () => {
    const { sdk } = makeSdk({ innerHashHex: '37' })
    const rpc = makeRpc()
    rpc.getTransaction.mockRejectedValue(new Error('RPC poll unavailable'))

    let producerError
    try {
      await feeBumpAndSubmit({
        xdr: 'X',
        secret: SECRET,
        passphrase: PASS,
        vaultAddr: VAULT,
        sdk,
        rpcServer: rpc,
      })
    } catch (error) {
      producerError = error
    }
    expect(producerError).toMatchObject({
      name: 'RelaySubmissionUnknownError',
      code: 'VF_SUBMISSION_UNKNOWN',
      httpStatus: 502,
      result: { hash: OUTER_HASH, status: 'PENDING', relayer: RELAYER_SOURCE },
    })

    const produced = relayApi.relayUnknownHttpResponse(producerError)
    expect(produced).toMatchObject({
      status: 502,
      body: {
        submission: 'unknown',
        hash: OUTER_HASH,
        status: 'PENDING',
        relayer: RELAYER_SOURCE,
      },
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: produced.status,
        json: async () => produced.body,
      }))
    )
    await expect(submitViaRelayClient({ xdr: 'X' })).rejects.toMatchObject({
      code: 'VF_SUBMISSION_UNKNOWN',
      result: { hash: OUTER_HASH, status: 'PENDING', relayer: RELAYER_SOURCE },
    })
    expect(rpc.sendTransaction).toHaveBeenCalledOnce()
  })

  it('returns PENDING (not an error) when the tx is still NOT_FOUND after the poll budget', async () => {
    const { sdk } = makeSdk({ innerHashHex: '44' })
    const rpc = makeRpc({ getStatuses: [] }) // always NOT_FOUND
    const out = await feeBumpAndSubmit({
      xdr: 'X',
      secret: SECRET,
      passphrase: PASS,
      vaultAddr: VAULT,
      sdk,
      rpcServer: rpc,
      pollTries: 2,
      pollIntervalMs: 0,
    })
    expect(out.status).toBe('PENDING')
    expect(out.hash).toBe(OUTER_HASH)
  })

  it('does not sleep after the final NOT_FOUND poll attempt', async () => {
    vi.useFakeTimers()
    let pending
    try {
      const { sdk } = makeSdk({ innerHashHex: '45' })
      const rpc = makeRpc({ getStatuses: [] })
      pending = feeBumpAndSubmit({
        xdr: 'X',
        secret: SECRET,
        passphrase: PASS,
        vaultAddr: VAULT,
        sdk,
        rpcServer: rpc,
        pollTries: 2,
        pollIntervalMs: 2000,
      })
      await vi.advanceTimersByTimeAsync(2000)
      expect(rpc.getTransaction).toHaveBeenCalledTimes(2)
      expect(vi.getTimerCount()).toBe(0)
      await expect(pending).resolves.toMatchObject({ status: 'PENDING', hash: OUTER_HASH })
    } finally {
      if (vi.getTimerCount() > 0) await vi.advanceTimersByTimeAsync(2000)
      await pending?.catch(() => {})
      vi.useRealTimers()
    }
  })

  it('rejects a non-allowlisted inner tx before ever touching the RPC (guard runs first)', async () => {
    const { sdk } = makeSdk()
    sdk.TransactionBuilder.fromXDR = vi.fn(() => ({
      fee: '100000',
      operations: [invokeOp('CATTACKER', 'drain')],
      hash: () => Buffer.from('99', 'hex'),
      sign: vi.fn(),
    }))
    const rpc = makeRpc()
    await expect(
      feeBumpAndSubmit({
        xdr: 'X',
        secret: SECRET,
        passphrase: PASS,
        vaultAddr: VAULT,
        sdk,
        rpcServer: rpc,
      })
    ).rejects.toBeInstanceOf(RelayError)
    expect(rpc.sendTransaction).not.toHaveBeenCalled()
  })
})

describe('loadStellarRelayConfig — canonical deployment facts', () => {
  it('derives the relay network/contracts/RPC entirely from tracked deployment JSON', () => {
    const config = loadStellarRelayConfig({ NODE_ENV: 'production' })
    expect(config).toMatchObject(STELLAR_RELAY_FACTS)
  })

  it.each([
    ['STELLAR_NETWORK_PASSPHRASE', 'wrong network'],
    ['SOROBAN_RPC_URL', 'https://rpc.example'],
    ['SOROBAN_VAULT_ADDRESS', TOKEN],
    ['SOROBAN_TOKEN_ADDRESS', VAULT],
    ['SOROBAN_ROUTER_ADDRESSES', STELLAR_RELAY_FACTS.exitRouterAddress],
    ['SOROBAN_EXIT_ROUTER_ADDRESS', STELLAR_RELAY_FACTS.vaultAddress],
  ])('rejects production drift for %s', (key, value) => {
    expect(() => loadStellarRelayConfig({ NODE_ENV: 'production', [key]: value })).toThrow(
      new RegExp(key)
    )
  })

  it.each([
    ['SOROBAN_RPC_URL', 'file:///tmp/rpc'],
    ['SOROBAN_VAULT_ADDRESS', 'CNOTASTRKEY'],
    ['SOROBAN_ROUTER_ADDRESSES', 'CNOTASTRKEY'],
    ['SOROBAN_AGENT_WASM_HASHES', 'abcd'],
    ['STELLAR_NETWORK_PASSPHRASE', ''],
  ])('strictly rejects an invalid development override for %s', (key, value) => {
    expect(() => loadStellarRelayConfig({ NODE_ENV: 'development', [key]: value })).toThrow(
      new RegExp(key)
    )
  })
})

describe('fee relay — real signed XDR security path', () => {
  const relayer = realSdk.Keypair.random()
  const owner = realSdk.Keypair.random()
  // Pinned to the smart-account-kit 0.2.10 / bindings 0.1.2 path used by ownerAuthorization.js.
  const webauthnVerifier = stellarDeployment.smartAccount.webauthnVerifierAddress
  const rpId = 'vibing-farmer.test'
  const origin = `https://${rpId}`
  const credentialId = Buffer.from('vf-real-auth-fixture')
  const p256 = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const wrongP256 = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const p256Jwk = p256.publicKey.export({ format: 'jwk' })
  const p256PublicKey = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(p256Jwk.x, 'base64url'),
    Buffer.from(p256Jwk.y, 'base64url'),
  ])
  const passkeyKeyData = Buffer.concat([p256PublicKey, credentialId])
  const passkeyOwner = realSdk.StrKey.encodeContract(realSdk.hash(passkeyKeyData))

  function exitAuthEntry({ ownerAddress, credentials }) {
    return new realSdk.xdr.SorobanAuthorizationEntry({
      credentials,
      rootInvocation: new realSdk.xdr.SorobanAuthorizedInvocation({
        function: realSdk.xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new realSdk.xdr.InvokeContractArgs({
            contractAddress: realSdk.Address.fromString(REAL_AGENT).toScAddress(),
            functionName: 'owner_withdraw',
            args: [realSdk.Address.fromString(ownerAddress).toScVal()],
          })
        ),
        subInvocations: [],
      }),
    })
  }

  function realExitTx({ ownerAddress = owner.publicKey(), sign = true } = {}) {
    const credentials = realSdk.xdr.SorobanCredentials.sorobanCredentialsSourceAccount()
    const call = new realSdk.Contract(REAL_AGENT).call(
      'owner_withdraw',
      realSdk.Address.fromString(ownerAddress).toScVal()
    )
    const tx = new realSdk.TransactionBuilder(new realSdk.Account(ownerAddress, '12'), {
      fee: '100',
      networkPassphrase: PASS,
    })
      .addOperation(
        realSdk.Operation.invokeHostFunction({
          func: call.body().invokeHostFunctionOp().hostFunction(),
          auth: [exitAuthEntry({ ownerAddress, credentials })],
        })
      )
      .setTimeout(300)
      .build()
    if (sign) tx.sign(owner)
    return tx
  }

  function unsignedAddressAuthEntry(ownerAddress) {
    return exitAuthEntry({
      ownerAddress,
      credentials: realSdk.xdr.SorobanCredentials.sorobanCredentialsAddress(
        new realSdk.xdr.SorobanAddressCredentials({
          address: realSdk.Address.fromString(ownerAddress).toScAddress(),
          nonce: realSdk.xdr.Int64.fromString('9'),
          signatureExpirationLedger: 0,
          signature: realSdk.xdr.ScVal.scvVoid(),
        })
      ),
    })
  }

  function addressAuthorizedExitTx(ownerAddress, signedEntry) {
    const call = new realSdk.Contract(REAL_AGENT).call(
      'owner_withdraw',
      realSdk.Address.fromString(ownerAddress).toScVal()
    )
    return new realSdk.TransactionBuilder(new realSdk.Account(relayer.publicKey(), '12'), {
      fee: '100',
      networkPassphrase: PASS,
    })
      .addOperation(
        realSdk.Operation.invokeHostFunction({
          func: call.body().invokeHostFunctionOp().hostFunction(),
          auth: [signedEntry],
        })
      )
      .setTimeout(300)
      .build()
  }

  async function sponsoredGExitTx({ signer = owner, expiration = 500 } = {}) {
    const signedEntry = await realSdk.authorizeEntry(
      unsignedAddressAuthEntry(owner.publicKey()),
      signer,
      expiration,
      PASS,
      owner.publicKey()
    )
    return addressAuthorizedExitTx(owner.publicKey(), signedEntry)
  }

  function lowS(signature) {
    const order = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551')
    const r = signature.subarray(0, 32)
    let s = BigInt(`0x${signature.subarray(32).toString('hex')}`)
    if (s > order / 2n) s = order - s
    return Buffer.concat([r, Buffer.from(s.toString(16).padStart(64, '0'), 'hex')])
  }

  function signedPasskeyEntry({ expiration = 500, signingKey = p256.privateKey } = {}) {
    const entry = realSdk.xdr.SorobanAuthorizationEntry.fromXDR(
      unsignedAddressAuthEntry(passkeyOwner).toXDR()
    )
    const credentials = entry.credentials().address()
    credentials.signatureExpirationLedger(expiration)
    const payload = canonicalAuthPayload(entry)
    const clientData = Buffer.from(
      JSON.stringify({
        type: 'webauthn.get',
        challenge: payload.toString('base64url'),
        origin,
        crossOrigin: false,
      })
    )
    const authenticatorData = Buffer.concat([
      createHash('sha256').update(rpId).digest(),
      Buffer.from([0x05]),
      Buffer.alloc(4),
    ])
    const signedData = Buffer.concat([
      authenticatorData,
      createHash('sha256').update(clientData).digest(),
    ])
    const signature = lowS(
      signP256('sha256', signedData, { key: signingKey, dsaEncoding: 'ieee-p1363' })
    )
    const signatureData = realSdk.xdr.ScVal.scvMap([
      new realSdk.xdr.ScMapEntry({
        key: realSdk.xdr.ScVal.scvSymbol('authenticator_data'),
        val: realSdk.xdr.ScVal.scvBytes(authenticatorData),
      }),
      new realSdk.xdr.ScMapEntry({
        key: realSdk.xdr.ScVal.scvSymbol('client_data'),
        val: realSdk.xdr.ScVal.scvBytes(clientData),
      }),
      new realSdk.xdr.ScMapEntry({
        key: realSdk.xdr.ScVal.scvSymbol('signature'),
        val: realSdk.xdr.ScVal.scvBytes(signature),
      }),
    ])
    const signerId = realSdk.xdr.ScVal.scvVec([
      realSdk.xdr.ScVal.scvSymbol('External'),
      realSdk.xdr.ScVal.scvAddress(realSdk.Address.fromString(webauthnVerifier).toScAddress()),
      realSdk.xdr.ScVal.scvBytes(passkeyKeyData),
    ])
    credentials.signature(
      realSdk.xdr.ScVal.scvVec([
        realSdk.xdr.ScVal.scvMap([
          new realSdk.xdr.ScMapEntry({
            key: signerId,
            val: realSdk.xdr.ScVal.scvBytes(signatureData.toXDR()),
          }),
        ]),
      ])
    )
    return entry
  }

  function sponsoredCExitTx(options = {}) {
    return addressAuthorizedExitTx(passkeyOwner, signedPasskeyEntry(options))
  }

  function replaceGSignature(tx, bytes) {
    const signerMap = tx.operations[0].auth[0].credentials().address().signature().vec()[0]
    const entry = signerMap
      .map()
      .find((candidate) => candidate.key().sym().toString() === 'signature')
    entry.val(realSdk.xdr.ScVal.scvBytes(bytes))
  }

  function replaceCSignature(tx, bytes) {
    const credentials = tx.operations[0].auth[0].credentials().address()
    const outerEntry = credentials.signature().vec()[0].map()[0]
    const signatureData = realSdk.xdr.ScVal.fromXDR(outerEntry.val().bytes())
    const signatureEntry = signatureData
      .map()
      .find((candidate) => candidate.key().sym().toString() === 'signature')
    signatureEntry.val(realSdk.xdr.ScVal.scvBytes(bytes))
    outerEntry.val(realSdk.xdr.ScVal.scvBytes(signatureData.toXDR()))
  }

  function authError(message) {
    throw new Error(`enforcing simulation auth rejected: ${message}`)
  }

  function exactMap(scVal, expectedKeys) {
    if (scVal.switch().name !== 'scvMap') authError('signature value is not a map')
    const entries = scVal.map() ?? []
    if (entries.length !== expectedKeys.length) authError('signature map field count mismatch')
    const out = new Map()
    for (const entry of entries) {
      if (entry.key().switch().name !== 'scvSymbol') authError('signature map key is not a symbol')
      out.set(entry.key().sym().toString(), entry.val())
    }
    if (out.size !== expectedKeys.length || expectedKeys.some((key) => !out.has(key))) {
      authError('signature map schema mismatch')
    }
    return out
  }

  function onlySignatureMap(credentials) {
    const signature = credentials.signature()
    if (signature.switch().name !== 'scvVec') authError('signature is not a signer vector')
    const signers = signature.vec() ?? []
    if (signers.length !== 1) authError('signature must contain exactly one signer')
    return signers[0]
  }

  function enforceSdkGAuthorization(tx, ownerAddress, currentLedger = 100) {
    const entry = tx.operations[0].auth[0]
    const credentials = entry.credentials().address()
    if (realSdk.Address.fromScAddress(credentials.address()).toString() !== ownerAddress) {
      authError('G authorizer mismatch')
    }
    if (Number(credentials.signatureExpirationLedger()) <= currentLedger) authError('expired')
    const signed = exactMap(onlySignatureMap(credentials), ['public_key', 'signature'])
    const publicKey = Buffer.from(signed.get('public_key').bytes())
    const signature = Buffer.from(signed.get('signature').bytes())
    const encoded = realSdk.StrKey.encodeEd25519PublicKey(publicKey)
    if (encoded !== ownerAddress) authError('G signing key does not equal authorizer')
    if (
      !realSdk.Keypair.fromPublicKey(ownerAddress).verify(canonicalAuthPayload(entry), signature)
    ) {
      authError('G signature is invalid')
    }
  }

  function enforcePasskeyAuthorization(tx, currentLedger = 100) {
    const entry = tx.operations[0].auth[0]
    const credentials = entry.credentials().address()
    const authorizer = realSdk.Address.fromScAddress(credentials.address()).toString()
    if (authorizer !== passkeyOwner) authError('C authorizer mismatch')
    if (Number(credentials.signatureExpirationLedger()) <= currentLedger) authError('expired')
    const outer = onlySignatureMap(credentials)
    if (outer.switch().name !== 'scvMap' || (outer.map() ?? []).length !== 1) {
      authError('C signature must contain one signer map entry')
    }
    const signerEntry = outer.map()[0]
    const signerId = signerEntry.key()
    if (signerId.switch().name !== 'scvVec') authError('C signer id is malformed')
    const signerParts = signerId.vec() ?? []
    if (
      signerParts.length !== 3 ||
      signerParts[0].switch().name !== 'scvSymbol' ||
      signerParts[0].sym().toString() !== 'External' ||
      signerParts[1].switch().name !== 'scvAddress' ||
      realSdk.Address.fromScAddress(signerParts[1].address()).toString() !== webauthnVerifier ||
      signerParts[2].switch().name !== 'scvBytes' ||
      !Buffer.from(signerParts[2].bytes()).equals(passkeyKeyData)
    ) {
      authError('C External signer id/key_data mismatch')
    }
    if (signerEntry.val().switch().name !== 'scvBytes')
      authError('C signature payload is malformed')
    const signatureData = realSdk.xdr.ScVal.fromXDR(signerEntry.val().bytes())
    const fields = exactMap(signatureData, ['authenticator_data', 'client_data', 'signature'])
    const authenticatorData = Buffer.from(fields.get('authenticator_data').bytes())
    const clientData = Buffer.from(fields.get('client_data').bytes())
    const signature = Buffer.from(fields.get('signature').bytes())
    if (authenticatorData.length < 37) authError('authenticator data is too short')
    if (!authenticatorData.subarray(0, 32).equals(createHash('sha256').update(rpId).digest())) {
      authError('RP ID hash mismatch')
    }
    if ((authenticatorData[32] & 0x05) !== 0x05)
      authError('user presence/verification flags missing')
    let client
    try {
      client = JSON.parse(clientData.toString('utf8'))
    } catch {
      authError('client data is not JSON')
    }
    if (
      client.type !== 'webauthn.get' ||
      client.challenge !== canonicalAuthPayload(entry).toString('base64url') ||
      client.origin !== origin ||
      client.crossOrigin !== false
    ) {
      authError('WebAuthn client data does not bind the canonical auth payload')
    }
    if (signature.length !== 64) authError('P-256 signature length mismatch')
    const curveOrder = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551')
    if (BigInt(`0x${signature.subarray(32).toString('hex')}`) > curveOrder / 2n) {
      authError('P-256 signature is not low-S')
    }
    const signedData = Buffer.concat([
      authenticatorData,
      createHash('sha256').update(clientData).digest(),
    ])
    const signerPublicKey = createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: signerParts[2].bytes().subarray(1, 33).toString('base64url'),
        y: signerParts[2].bytes().subarray(33, 65).toString('base64url'),
      },
      format: 'jwk',
    })
    if (
      !verifyP256(
        'sha256',
        signedData,
        { key: signerPublicKey, dsaEncoding: 'ieee-p1363' },
        signature
      )
    ) {
      authError('P-256 signature is invalid')
    }
  }

  function enforceAddressAuthorization(tx, currentLedger = 100) {
    if ((tx.operations ?? []).length !== 1) authError('operation count mismatch')
    const operation = tx.operations[0]
    if (operation.source) authError('operation source override')
    if ((operation.auth ?? []).length !== 1) authError('auth count mismatch')
    const entry = operation.auth[0]
    const root = entry.rootInvocation()
    if ((root.subInvocations() ?? []).length !== 0) authError('sibling invocation')
    if (
      root.function().switch().name !== 'sorobanAuthorizedFunctionTypeContractFn' ||
      !root.function().contractFn().toXDR().equals(operation.func.invokeContract().toXDR())
    ) {
      authError('auth root does not match operation')
    }
    const credentials = entry.credentials()
    if (credentials.switch().name === 'sorobanCredentialsSourceAccount') return
    if (credentials.switch().name !== 'sorobanCredentialsAddress') authError('credential kind')
    const authorizer = realSdk.Address.fromScAddress(credentials.address().address()).toString()
    if (authorizer.startsWith('G')) enforceSdkGAuthorization(tx, authorizer, currentLedger)
    else enforcePasskeyAuthorization(tx, currentLedger)
  }

  function realRpc(
    simulation = { transactionData: {}, result: { retval: {} } },
    { currentLedger = 100 } = {}
  ) {
    return {
      getLatestLedger: vi.fn(async () => ({ sequence: currentLedger })),
      simulateTransaction: vi.fn(async (tx) => {
        enforceAddressAuthorization(tx, currentLedger)
        return simulation
      }),
      sendTransaction: vi.fn(async () => ({ status: 'PENDING', hash: OUTER_HASH })),
      getTransaction: vi.fn(async () => ({ status: 'SUCCESS' })),
    }
  }

  function canonicalAuthPayload(entry) {
    const credentials = entry.credentials().address()
    const preimage = realSdk.xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
      new realSdk.xdr.HashIdPreimageSorobanAuthorization({
        networkId: realSdk.hash(Buffer.from(PASS)),
        nonce: credentials.nonce(),
        signatureExpirationLedger: credentials.signatureExpirationLedger(),
        invocation: entry.rootInvocation(),
      })
    )
    return createHash('sha256').update(preimage.toXDR()).digest()
  }

  function submitReal(tx, overrides = {}) {
    const rpcServer = overrides.rpcServer || realRpc()
    const args = {
      xdr: tx.toXDR(),
      secret: relayer.secret(),
      passphrase: PASS,
      expectedNetworkPassphrase: PASS,
      vaultAddr: VAULT,
      tokenAddr: TOKEN,
      agentWasmHashes: [CURRENT_AGENT_HASH],
      getWasmHash: vi.fn(async () => CURRENT_AGENT_HASH),
      readAgentScope: vi.fn(async () => ({
        owner: overrides.ownerAddress || owner.publicKey(),
        target: VAULT,
        token: TOKEN,
        kind: 0,
        revoked: false,
      })),
      readAccountAuthorization: vi.fn(async (account) => ({
        account,
        masterWeight: 1,
        mediumThreshold: overrides.mediumThreshold ?? 1,
        signers: [],
      })),
      sdk: realSdk,
      rpcServer,
      pollIntervalMs: 0,
      ...overrides,
    }
    delete args.ownerAddress
    delete args.mediumThreshold
    return { promise: feeBumpAndSubmit(args), rpcServer }
  }

  beforeEach(() => _clearSeen())

  it('uses an SDK-produced cryptographically valid sponsored G authorization entry', async () => {
    const tx = await sponsoredGExitTx()
    expect(() => enforceSdkGAuthorization(tx, owner.publicKey())).not.toThrow()
  })

  it('takes valid signed XDR through current auth, enforcing simulation, real fee bump, and submission', async () => {
    const { promise, rpcServer } = submitReal(realExitTx())
    await expect(promise).resolves.toMatchObject({
      status: 'SUCCESS',
      relayer: relayer.publicKey(),
    })
    expect(rpcServer.simulateTransaction).toHaveBeenCalledOnce()
    const submitted = rpcServer.sendTransaction.mock.calls[0][0]
    expect(submitted).toBeInstanceOf(realSdk.FeeBumpTransaction)
  })

  it.each([
    ['missing signature', null],
    [
      'wrong hint',
      (tx) => {
        const signature = tx.signatures[0]
        tx.signatures[0] = new realSdk.xdr.DecoratedSignature({
          hint: Buffer.alloc(4, 0),
          signature: signature.signature(),
        })
      },
    ],
    [
      'invalid signature',
      (tx) => {
        const signature = tx.signatures[0]
        tx.signatures[0] = new realSdk.xdr.DecoratedSignature({
          hint: signature.hint(),
          signature: Buffer.alloc(64, 0),
        })
      },
    ],
  ])('rejects %s before simulation', async (_label, mutate) => {
    const tx = realExitTx({ sign: Boolean(mutate) })
    mutate?.(tx)
    const { promise, rpcServer } = submitReal(tx)
    await expect(promise).rejects.toThrow(/signature|hint/i)
    expect(rpcServer.simulateTransaction).not.toHaveBeenCalled()
    expect(rpcServer.sendTransaction).not.toHaveBeenCalled()
  })

  it('rejects valid crypto with insufficient current signer weight before simulation', async () => {
    const { promise, rpcServer } = submitReal(realExitTx(), { mediumThreshold: 2 })
    await expect(promise).rejects.toThrow(/threshold/i)
    expect(rpcServer.simulateTransaction).not.toHaveBeenCalled()
  })

  it.each([
    ['G', () => sponsoredGExitTx(), () => owner.publicKey()],
    ['C', () => sponsoredCExitTx(), () => passkeyOwner],
  ])(
    'takes a real sponsored %s auth entry through authorization, enforcing simulation, fee bump, and submission',
    async (_kind, build, ownerAddress) => {
      const tx = await build()
      const expectedOwner = ownerAddress()
      const signedAuthXdr = tx.operations[0].auth[0].toXDR('base64')
      const { promise, rpcServer } = submitReal(tx, { ownerAddress: expectedOwner })
      await expect(promise).resolves.toMatchObject({ status: 'SUCCESS' })
      const simulated = rpcServer.simulateTransaction.mock.calls[0][0]
      expect(simulated.operations[0].auth[0].toXDR('base64')).toBe(signedAuthXdr)
      expect(rpcServer.sendTransaction).toHaveBeenCalledOnce()
      expect(rpcServer.sendTransaction.mock.calls[0][0]).toBeInstanceOf(realSdk.FeeBumpTransaction)
    }
  )

  it.each([
    [
      'mutated sponsored G signature',
      async () => {
        const tx = await sponsoredGExitTx()
        replaceGSignature(tx, Buffer.alloc(64, 1))
        return { tx, ownerAddress: owner.publicKey() }
      },
    ],
    [
      'dummy sponsored G signature bytes',
      async () => {
        const tx = await sponsoredGExitTx()
        tx.operations[0].auth[0]
          .credentials()
          .address()
          .signature(realSdk.xdr.ScVal.scvBytes(Buffer.alloc(64, 7)))
        return { tx, ownerAddress: owner.publicKey() }
      },
    ],
    [
      'wrong sponsored G key',
      async () => ({
        tx: await sponsoredGExitTx({ signer: realSdk.Keypair.random() }),
        ownerAddress: owner.publicKey(),
      }),
    ],
    [
      'mutated sponsored C signature',
      async () => {
        const tx = sponsoredCExitTx()
        replaceCSignature(tx, Buffer.alloc(64, 2))
        return { tx, ownerAddress: passkeyOwner }
      },
    ],
    [
      'dummy sponsored C signature bytes',
      async () => {
        const tx = sponsoredCExitTx()
        tx.operations[0].auth[0]
          .credentials()
          .address()
          .signature(realSdk.xdr.ScVal.scvBytes(Buffer.alloc(64, 7)))
        return { tx, ownerAddress: passkeyOwner }
      },
    ],
    [
      'wrong sponsored C key',
      async () => ({
        tx: sponsoredCExitTx({ signingKey: wrongP256.privateKey }),
        ownerAddress: passkeyOwner,
      }),
    ],
  ])('rejects %s in enforcing simulation before fee-bump submission', async (_label, build) => {
    const { tx, ownerAddress } = await build()
    const { promise, rpcServer } = submitReal(tx, { ownerAddress })
    await expect(promise).rejects.toThrow(/auth|signature|signer/i)
    expect(rpcServer.simulateTransaction).toHaveBeenCalledOnce()
    expect(rpcServer.sendTransaction).not.toHaveBeenCalled()
  })

  it.each([
    ['expired sponsored G auth', () => sponsoredGExitTx({ expiration: 100 }), owner.publicKey()],
    ['expired sponsored C auth', () => sponsoredCExitTx({ expiration: 100 }), passkeyOwner],
  ])('rejects %s before fee-bump submission', async (_label, build, ownerAddress) => {
    const tx = await build()
    const { promise, rpcServer } = submitReal(tx, { ownerAddress })
    await expect(promise).rejects.toThrow(/expired/i)
    expect(rpcServer.sendTransaction).not.toHaveBeenCalled()
  })

  it('rejects an empty enforcing simulation response before fee-bump construction', async () => {
    const rpcServer = realRpc({})
    const { promise } = submitReal(realExitTx(), { rpcServer })
    await expect(promise).rejects.toThrow(/simulation/i)
    expect(rpcServer.sendTransaction).not.toHaveBeenCalled()
  })

  it.each([
    ['network', { expectedNetworkPassphrase: 'wrong network' }],
    ['vault contract', { vaultAddr: TOKEN }],
  ])('rejects canonical %s drift before sponsorship', async (_label, overrides) => {
    const { promise, rpcServer } = submitReal(realExitTx(), overrides)
    await expect(promise).rejects.toThrow(/network|vault|scope|allowlist|configured/i)
    expect(rpcServer.sendTransaction).not.toHaveBeenCalled()
  })
})

// ────────────────────────────── assertRelayableTransaction ──────────────────────────────

describe('assertRelayableTransaction — structural gate', () => {
  it('rejects a multi-operation tx', async () => {
    const tx = depositTx(VAULT, 'deposit')
    tx.operations.push(tx.operations[0])
    await expect(
      assertRelayableTransaction(tx, { sdk: sdkAddr, vaultAddr: VAULT })
    ).rejects.toThrow(RelayError)
  })
  it('rejects a non-invoke op', async () => {
    await expect(
      assertRelayableTransaction({ operations: [{ type: 'payment' }] }, { sdk: sdkAddr })
    ).rejects.toThrow(RelayError)
  })
  it('rejects a zero-operation tx', async () => {
    await expect(assertRelayableTransaction({ operations: [] }, { sdk: sdkAddr })).rejects.toThrow(
      RelayError
    )
  })
  it('rejects every contract when nothing is configured (deny by default)', async () => {
    await expect(
      assertRelayableTransaction(depositTx(VAULT, 'deposit'), { sdk: sdkAddr })
    ).rejects.toThrow(RelayError)
  })
})

describe('assertRelayableTransaction — vault deposit/redeem (unchanged)', () => {
  it('passes a single deposit op to the configured vault', async () => {
    await expect(
      assertRelayableTransaction(depositTx(VAULT, 'deposit'), { sdk: sdkAddr, vaultAddr: VAULT })
    ).resolves.toBeUndefined()
  })
  it('passes a vault redeem (F11 exit leg 1)', async () => {
    await expect(
      assertRelayableTransaction(depositTx(VAULT, 'redeem'), { sdk: sdkAddr, vaultAddr: VAULT })
    ).resolves.toBeUndefined()
  })
  it('rejects a call to a different contract', async () => {
    await expect(
      assertRelayableTransaction(depositTx('CWRONG', 'deposit'), { sdk: sdkAddr, vaultAddr: VAULT })
    ).rejects.toThrow(RelayError)
  })
  it('rejects a non-deposit/redeem vault function', async () => {
    await expect(
      assertRelayableTransaction(depositTx(VAULT, 'withdraw'), { sdk: sdkAddr, vaultAddr: VAULT })
    ).rejects.toThrow(RelayError)
  })
})

describe('assertRelayableTransaction — funding_router grant/pull (schema-validated)', () => {
  const grantArgs = [
    { __addr: 'GOWNER' },
    { __vec: [] },
    { __u32: 1000 },
    { __vec: [{ __addr: 'CAGENT' }] },
  ]
  const pullArgs = [{ __addr: 'CAGENT' }, { __amount: 500_000n }]

  it('rejects router.grant when no router is configured (fail closed)', async () => {
    await expect(
      assertRelayableTransaction(depositTx(ROUTER, 'grant', grantArgs), { sdk: sdkAddr })
    ).rejects.toThrow(RelayError)
  })
  it('passes router.grant with a well-formed argument schema', async () => {
    await expect(
      assertRelayableTransaction(depositTx(ROUTER, 'grant', grantArgs), {
        sdk: sdkAddr,
        routerAddrs: [ROUTER],
      })
    ).resolves.toBeUndefined()
  })
  it('passes router.pull with a well-formed argument schema', async () => {
    await expect(
      assertRelayableTransaction(depositTx(ROUTER, 'pull', pullArgs), {
        sdk: sdkAddr,
        routerAddrs: [ROUTER],
      })
    ).resolves.toBeUndefined()
  })
  it('rejects router.grant with the wrong argument count', async () => {
    await expect(
      assertRelayableTransaction(depositTx(ROUTER, 'grant', grantArgs.slice(0, 3)), {
        sdk: sdkAddr,
        routerAddrs: [ROUTER],
      })
    ).rejects.toThrow(RelayError)
  })
  it('rejects router.grant whose owner argument is not an address (schema mismatch)', async () => {
    const bad = [{ __vec: [] }, { __vec: [] }, { __u32: 1000 }, { __vec: [] }]
    await expect(
      assertRelayableTransaction(depositTx(ROUTER, 'grant', bad), {
        sdk: sdkAddr,
        routerAddrs: [ROUTER],
      })
    ).rejects.toThrow(RelayError)
  })
  it('rejects router.pull whose amount argument is not an i128 (schema mismatch)', async () => {
    const bad = [{ __addr: 'CAGENT' }, { __addr: 'CWRONGTYPE' }]
    await expect(
      assertRelayableTransaction(depositTx(ROUTER, 'pull', bad), {
        sdk: sdkAddr,
        routerAddrs: [ROUTER],
      })
    ).rejects.toThrow(RelayError)
  })
  it('rejects any other function on the configured router (no wider loosening)', async () => {
    await expect(
      assertRelayableTransaction(depositTx(ROUTER, 'sweep'), {
        sdk: sdkAddr,
        routerAddrs: [ROUTER],
      })
    ).rejects.toThrow(RelayError)
  })
  it('rejects grant/pull on a different contract even with the router configured', async () => {
    await expect(
      assertRelayableTransaction(depositTx('COTHER', 'pull', pullArgs), {
        sdk: sdkAddr,
        routerAddrs: [ROUTER],
      })
    ).rejects.toThrow(RelayError)
  })
  it('leaves the vault-deposit branch untouched when the router is configured', async () => {
    await expect(
      assertRelayableTransaction(depositTx(VAULT, 'deposit'), {
        sdk: sdkAddr,
        vaultAddr: VAULT,
        routerAddrs: [ROUTER],
      })
    ).resolves.toBeUndefined()
  })
  it('passes grant/pull on EITHER router when v1 and v2 are both listed (dual-support migration)', async () => {
    const routers = [ROUTER_V1, ROUTER_V2]
    await expect(
      assertRelayableTransaction(depositTx(ROUTER_V1, 'grant', grantArgs), {
        sdk: sdkAddr,
        routerAddrs: routers,
      })
    ).resolves.toBeUndefined()
    await expect(
      assertRelayableTransaction(depositTx(ROUTER_V2, 'pull', pullArgs), {
        sdk: sdkAddr,
        routerAddrs: routers,
      })
    ).resolves.toBeUndefined()
  })
})

describe('assertRelayableTransaction — funding_router grant_v3/pull_v3 (Task 4, schema-validated)', () => {
  const grantV3Args = [
    { __addr: 'GOWNER' },
    { __addr: 'CTOKEN' },
    { __amount: 300_000_000n },
    { __amount: 200_000_000n },
    { __u32: 1000 },
    { __vec: [{ __addr: 'CAGENT' }] },
  ]
  const pullV3Args = [
    { __bytes: Buffer.alloc(32, 1) },
    { __bytes: Buffer.alloc(32, 2) },
    { __addr: 'CAGENT' },
    { __amount: 500_000n },
  ]

  it('rejects router.grant_v3 when no router is configured (fail closed)', async () => {
    await expect(
      assertRelayableTransaction(depositTx(ROUTER, 'grant_v3', grantV3Args), { sdk: sdkAddr })
    ).rejects.toThrow(RelayError)
  })
  it('passes router.grant_v3 with a well-formed argument schema', async () => {
    await expect(
      assertRelayableTransaction(depositTx(ROUTER, 'grant_v3', grantV3Args), {
        sdk: sdkAddr,
        routerAddrs: [ROUTER],
      })
    ).resolves.toBeUndefined()
  })
  it('passes router.pull_v3 with a well-formed argument schema', async () => {
    await expect(
      assertRelayableTransaction(depositTx(ROUTER, 'pull_v3', pullV3Args), {
        sdk: sdkAddr,
        routerAddrs: [ROUTER],
      })
    ).resolves.toBeUndefined()
  })
  it('rejects router.grant_v3 with the wrong argument count', async () => {
    await expect(
      assertRelayableTransaction(depositTx(ROUTER, 'grant_v3', grantV3Args.slice(0, 5)), {
        sdk: sdkAddr,
        routerAddrs: [ROUTER],
      })
    ).rejects.toThrow(RelayError)
  })
  it('rejects router.grant_v3 whose token argument is not an address (schema mismatch)', async () => {
    const bad = [
      { __addr: 'GOWNER' },
      { __amount: 1n },
      { __amount: 300_000_000n },
      { __amount: 200_000_000n },
      { __u32: 1000 },
      { __vec: [] },
    ]
    await expect(
      assertRelayableTransaction(depositTx(ROUTER, 'grant_v3', bad), {
        sdk: sdkAddr,
        routerAddrs: [ROUTER],
      })
    ).rejects.toThrow(RelayError)
  })
  it('rejects router.pull_v3 whose permission_id is not 32 bytes (schema mismatch)', async () => {
    const bad = [
      { __bytes: Buffer.alloc(16, 1) },
      { __bytes: Buffer.alloc(32, 2) },
      { __addr: 'CAGENT' },
      { __amount: 500_000n },
    ]
    await expect(
      assertRelayableTransaction(depositTx(ROUTER, 'pull_v3', bad), {
        sdk: sdkAddr,
        routerAddrs: [ROUTER],
      })
    ).rejects.toThrow(RelayError)
  })
  it('rejects router.pull_v3 fake bytes32 values (32-char string or array)', async () => {
    for (const fake of ['a'.repeat(32), Array.from({ length: 32 }, (_, i) => i)]) {
      const bad = [
        { __bytes: fake },
        { __bytes: Buffer.alloc(32, 2) },
        { __addr: 'CAGENT' },
        { __amount: 500_000n },
      ]
      await expect(
        assertRelayableTransaction(depositTx(ROUTER, 'pull_v3', bad), {
          sdk: sdkAddr,
          routerAddrs: [ROUTER],
        })
      ).rejects.toThrow(RelayError)
    }
  })
  it('rejects router.pull_v3 whose amount argument is not an i128 (schema mismatch)', async () => {
    const bad = [
      { __bytes: Buffer.alloc(32, 1) },
      { __bytes: Buffer.alloc(32, 2) },
      { __addr: 'CAGENT' },
      { __addr: 'CWRONGTYPE' },
    ]
    await expect(
      assertRelayableTransaction(depositTx(ROUTER, 'pull_v3', bad), {
        sdk: sdkAddr,
        routerAddrs: [ROUTER],
      })
    ).rejects.toThrow(RelayError)
  })
  it('rejects grant_v3/pull_v3 on a different contract even with the router configured', async () => {
    await expect(
      assertRelayableTransaction(depositTx('COTHER', 'pull_v3', pullV3Args), {
        sdk: sdkAddr,
        routerAddrs: [ROUTER],
      })
    ).rejects.toThrow(RelayError)
  })
})

describe('assertRelayableTransaction — funding_router Playbook Stage 3 harness functions', () => {
  const b32 = (byte) => Buffer.alloc(32, byte)
  const validHarness = (overrides = {}) => ({
    playbook: b32(1),
    guard: 'CGUARD',
    guardian: 'GGUARDIAN',
    max_tranche: 200_000_000n,
    min_tranche: 10_000_000n,
    min_interval_s: 3_600n,
    max_util_bps: 8_500,
    ladder: [
      { cap_bps: 1_000, min_runs: 0, min_age_s: 0n },
      { cap_bps: 4_000, min_runs: 3, min_age_s: 259_200n },
    ],
    ...overrides,
  })
  const validAgentInit = (overrides = {}) => ({
    signer: b32(2),
    exit_signer: b32(3),
    salt: b32(4),
    cap: 100_000_000n,
    token: 'CTOKEN',
    target: 'CVAULT',
    kind: 0,
    mint_recipient: b32(0),
    destination_domain: 0,
    period_duration: 86_400n,
    expiry: 2_000_000n,
    ...overrides,
  })
  const grantHArgs = [
    { __addr: 'GOWNER' },
    { __addr: 'CTOKEN' },
    { __amount: 1_000_000_000n },
    { __u32: 10_000 },
    validHarness(),
    { __vec: [validAgentInit()] },
  ]
  const enterArgs = [
    { __bytes: b32(10) },
    { __bytes: b32(11) },
    { __u32: 0 },
    { __bytes: b32(12) },
    { __addr: 'CAGENT' },
    { __amount: 50_000_000n },
  ]
  const setPlaybookArgs = [{ __bytes: b32(10) }, validHarness()]
  const lowerArgs = [{ __bytes: b32(10) }, { __u32: 0 }, { __addr: 'GGUARDIAN' }]
  const pauseArgs = [{ __bytes: b32(10) }, { __addr: 'GGUARDIAN' }]
  const unpauseArgs = [{ __bytes: b32(10) }]
  const revokeHArgs = [{ __bytes: b32(10) }]
  const opts = { sdk: sdkAddr, routerAddrs: [ROUTER] }

  it.each([
    ['grant_h', grantHArgs],
    ['enter', enterArgs],
    ['set_playbook', setPlaybookArgs],
    ['lower', lowerArgs],
    ['pause', pauseArgs],
    ['unpause', unpauseArgs],
    ['revoke_h', revokeHArgs],
  ])('allows well-formed router.%s on an allowlisted router', async (fn, args) => {
    await expect(
      assertRelayableTransaction(depositTx(ROUTER, fn, args), opts)
    ).resolves.toBeUndefined()
  })

  it.each([
    ['grant_h', grantHArgs],
    ['enter', enterArgs],
    ['set_playbook', setPlaybookArgs],
    ['lower', lowerArgs],
    ['pause', pauseArgs],
    ['unpause', unpauseArgs],
    ['revoke_h', revokeHArgs],
  ])(
    'rejects router.%s on a non-allowlisted contract or when router list is empty',
    async (fn, args) => {
      await expect(assertRelayableTransaction(depositTx('COTHER', fn, args), opts)).rejects.toThrow(
        RelayError
      )
      await expect(
        assertRelayableTransaction(depositTx(ROUTER, fn, args), { sdk: sdkAddr })
      ).rejects.toThrow(RelayError)
    }
  )

  it('rejects malformed grant_h schemas', async () => {
    await expect(
      assertRelayableTransaction(depositTx(ROUTER, 'grant_h', grantHArgs.slice(0, 5)), opts)
    ).rejects.toThrow(RelayError)
    // max_util_bps > 10_000
    await expect(
      assertRelayableTransaction(
        depositTx(ROUTER, 'grant_h', [
          ...grantHArgs.slice(0, 4),
          validHarness({ max_util_bps: 10_001 }),
          grantHArgs[5],
        ]),
        opts
      )
    ).rejects.toThrow(RelayError)
    // empty ladder / >4 rungs / extra key
    for (const badHarness of [
      validHarness({ ladder: [] }),
      validHarness({
        ladder: [1, 2, 3, 4, 5].map((i) => ({
          cap_bps: i * 1000,
          min_runs: i,
          min_age_s: BigInt(i),
        })),
      }),
      { ...validHarness(), extra: 1 },
      validHarness({ min_interval_s: 3600 }), // number instead of u64 bigint
    ]) {
      await expect(
        assertRelayableTransaction(
          depositTx(ROUTER, 'grant_h', [...grantHArgs.slice(0, 4), badHarness, grantHArgs[5]]),
          opts
        )
      ).rejects.toThrow(RelayError)
    }
    // empty agents / bad agent init
    await expect(
      assertRelayableTransaction(
        depositTx(ROUTER, 'grant_h', [...grantHArgs.slice(0, 5), { __vec: [] }]),
        opts
      )
    ).rejects.toThrow(RelayError)
    await expect(
      assertRelayableTransaction(
        depositTx(ROUTER, 'grant_h', [
          ...grantHArgs.slice(0, 5),
          { __vec: [validAgentInit({ exit_signer: 'not-bytes32' })] },
        ]),
        opts
      )
    ).rejects.toThrow(RelayError)
  })

  it('accepts grant_h with null exit_signer', async () => {
    await expect(
      assertRelayableTransaction(
        depositTx(ROUTER, 'grant_h', [
          ...grantHArgs.slice(0, 5),
          { __vec: [validAgentInit({ exit_signer: null })] },
        ]),
        opts
      )
    ).resolves.toBeUndefined()
  })

  it('rejects grant_h agent init missing exit_signer with extra key or exit_signer equal to signer', async () => {
    const missingExitWithExtra = validAgentInit()
    delete missingExitWithExtra.exit_signer
    missingExitWithExtra.unexpected = true
    await expect(
      assertRelayableTransaction(
        depositTx(ROUTER, 'grant_h', [
          ...grantHArgs.slice(0, 5),
          { __vec: [missingExitWithExtra] },
        ]),
        opts
      )
    ).rejects.toThrow(RelayError)

    await expect(
      assertRelayableTransaction(
        depositTx(ROUTER, 'grant_h', [
          ...grantHArgs.slice(0, 5),
          { __vec: [validAgentInit({ signer: b32(9), exit_signer: b32(9) })] },
        ]),
        opts
      )
    ).rejects.toThrow(RelayError)
  })

  it('rejects malformed enter, set_playbook, lower, pause, unpause, and revoke_h schemas', async () => {
    const cases = [
      ['enter', enterArgs.slice(0, 5)],
      ['enter', [{ __bytes: b32(10).subarray(0, 16) }, ...enterArgs.slice(1)]],
      ['enter', [...enterArgs.slice(0, 2), { __u32: -1 }, ...enterArgs.slice(3)]],
      ['enter', [...enterArgs.slice(0, 5), { __u32: 50 }]],
      ['set_playbook', [{ __bytes: b32(10) }]],
      ['set_playbook', [{ __bytes: b32(10) }, validHarness({ playbook: b32(1).subarray(0, 8) })]],
      ['lower', lowerArgs.slice(0, 2)],
      ['lower', [{ __bytes: b32(10) }, { __amount: 0n }, { __addr: 'GGUARDIAN' }]],
      ['pause', [{ __bytes: b32(10) }]],
      ['pause', [{ __bytes: b32(10) }, { __u32: 1 }]],
      ['unpause', []],
      ['unpause', [{ __bytes: b32(10) }, { __u32: 1 }]],
      ['unpause', [{ __bytes: 'a'.repeat(32) }]],
      ['revoke_h', []],
      ['revoke_h', [{ __addr: 'GOWNER' }]],
    ]
    for (const [fn, args] of cases) {
      await expect(assertRelayableTransaction(depositTx(ROUTER, fn, args), opts)).rejects.toThrow(
        RelayError
      )
    }
  })
})

describe('assertRelayableTransaction — exit_router sweep (one-popup full exit)', () => {
  const sweepArgs = (to) => [
    { __addr: 'GOWNER' },
    { __vec: [{ __addr: 'CAGENT1' }, { __addr: 'CAGENT2' }] },
    { __addr: to },
  ]

  it('passes sweep when to === owner and every agent is a pinned wasm', async () => {
    const getWasmHash = vi.fn(async () => AGENT_HASH)
    await expect(
      assertRelayableTransaction(depositTx(EXIT_ROUTER, 'sweep', sweepArgs('GOWNER')), {
        sdk: sdkAddr,
        exitRouterAddr: EXIT_ROUTER,
        agentWasmHashes: [AGENT_HASH],
        getWasmHash,
      })
    ).resolves.toBeUndefined()
    expect(getWasmHash).toHaveBeenCalledWith('CAGENT1')
    expect(getWasmHash).toHaveBeenCalledWith('CAGENT2')
  })
  it('rejects sweep when to !== owner (recipient must be the sweeping owner)', async () => {
    const getWasmHash = vi.fn(async () => AGENT_HASH)
    await expect(
      assertRelayableTransaction(depositTx(EXIT_ROUTER, 'sweep', sweepArgs('GATTACKER')), {
        sdk: sdkAddr,
        exitRouterAddr: EXIT_ROUTER,
        agentWasmHashes: [AGENT_HASH],
        getWasmHash,
      })
    ).rejects.toThrow(RelayError)
  })
  it('rejects sweep when any listed agent is not a pinned wasm', async () => {
    const getWasmHash = vi.fn(async (addr) =>
      addr === 'CAGENT2' ? 'deadbeef'.repeat(8) : AGENT_HASH
    )
    await expect(
      assertRelayableTransaction(depositTx(EXIT_ROUTER, 'sweep', sweepArgs('GOWNER')), {
        sdk: sdkAddr,
        exitRouterAddr: EXIT_ROUTER,
        agentWasmHashes: [AGENT_HASH],
        getWasmHash,
      })
    ).rejects.toThrow(RelayError)
  })
  it('rejects sweep with an empty agents vec', async () => {
    await expect(
      assertRelayableTransaction(
        depositTx(EXIT_ROUTER, 'sweep', [
          { __addr: 'GOWNER' },
          { __vec: [] },
          { __addr: 'GOWNER' },
        ]),
        {
          sdk: sdkAddr,
          exitRouterAddr: EXIT_ROUTER,
          agentWasmHashes: [AGENT_HASH],
          getWasmHash: vi.fn(),
        }
      )
    ).rejects.toThrow(RelayError)
  })
  it('rejects sweep when the exit router is not configured (fail closed)', async () => {
    await expect(
      assertRelayableTransaction(depositTx(EXIT_ROUTER, 'sweep', sweepArgs('GOWNER')), {
        sdk: sdkAddr,
        agentWasmHashes: [AGENT_HASH],
        getWasmHash: vi.fn(async () => AGENT_HASH),
      })
    ).rejects.toThrow(RelayError)
  })
  it('rejects a non-sweep function on the exit router', async () => {
    await expect(
      assertRelayableTransaction(depositTx(EXIT_ROUTER, 'revoke'), {
        sdk: sdkAddr,
        exitRouterAddr: EXIT_ROUTER,
      })
    ).rejects.toThrow(RelayError)
  })
  it('rejects sweep when no agent wasm pin is configured at all (fail closed)', async () => {
    await expect(
      assertRelayableTransaction(depositTx(EXIT_ROUTER, 'sweep', sweepArgs('GOWNER')), {
        sdk: sdkAddr,
        exitRouterAddr: EXIT_ROUTER,
      })
    ).rejects.toThrow(RelayError)
  })
})

describe('assertRelayableTransaction — pinned agent: revoke / owner_withdraw / set_exit_signer', () => {
  const AGENT = 'CAGENTPINNED'
  const cfg = (over = {}) => ({
    sdk: sdkAddr,
    agentWasmHashes: [AGENT_HASH],
    getWasmHash: vi.fn(async () => AGENT_HASH),
    ...over,
  })

  it('passes agent.revoke() on a pinned agent with no arguments', async () => {
    await expect(
      assertRelayableTransaction(depositTx(AGENT, 'revoke'), cfg())
    ).resolves.toBeUndefined()
  })
  it('rejects agent.revoke() carrying unexpected arguments', async () => {
    await expect(
      assertRelayableTransaction(depositTx(AGENT, 'revoke', [{ __addr: 'GX' }]), cfg())
    ).rejects.toThrow(RelayError)
  })
  it('rejects agent.owner_withdraw without canonical XDR/auth/scope proof', async () => {
    await expect(
      assertRelayableTransaction(depositTx(AGENT, 'owner_withdraw', [{ __addr: 'GOWNER' }]), cfg())
    ).rejects.toThrow(RelayError)
  })
  it('rejects agent.owner_withdraw with a missing/malformed to argument', async () => {
    await expect(
      assertRelayableTransaction(depositTx(AGENT, 'owner_withdraw', []), cfg())
    ).rejects.toThrow(RelayError)
    await expect(
      assertRelayableTransaction(depositTx(AGENT, 'owner_withdraw', [{ __amount: 1n }]), cfg())
    ).rejects.toThrow(RelayError)
  })
  it('passes agent.set_exit_signer(bytes32)', async () => {
    await expect(
      assertRelayableTransaction(
        depositTx(AGENT, 'set_exit_signer', [{ __bytes: Buffer.alloc(32, 7) }]),
        cfg()
      )
    ).resolves.toBeUndefined()
  })
  it('rejects agent.set_exit_signer with a wrong-length key', async () => {
    await expect(
      assertRelayableTransaction(
        depositTx(AGENT, 'set_exit_signer', [{ __bytes: Buffer.alloc(16) }]),
        cfg()
      )
    ).rejects.toThrow(RelayError)
  })
  it('rejects agent.set_exit_signer fake bytes32 values (32-char string or array)', async () => {
    for (const fake of ['a'.repeat(32), Array.from({ length: 32 }, (_, i) => i)]) {
      await expect(
        assertRelayableTransaction(depositTx(AGENT, 'set_exit_signer', [{ __bytes: fake }]), cfg())
      ).rejects.toThrow(RelayError)
    }
  })
  it('rejects an unrelayable function on an otherwise-pinned agent', async () => {
    await expect(
      assertRelayableTransaction(
        depositTx(AGENT, 'deposit', [{ __addr: 'X' }, { __amount: 1n }]),
        cfg()
      )
    ).rejects.toThrow(RelayError)
  })
  it('rejects when the contract is not a pinned agent wasm (fail closed, unknown contract)', async () => {
    const getWasmHash = vi.fn(async () => 'deadbeef'.repeat(8))
    await expect(
      assertRelayableTransaction(depositTx('CUNKNOWN', 'revoke'), cfg({ getWasmHash }))
    ).rejects.toThrow(RelayError)
  })
  it('rejects every pinned-agent action when no wasm pin is configured at all (fail closed)', async () => {
    await expect(
      assertRelayableTransaction(depositTx(AGENT, 'revoke'), { sdk: sdkAddr })
    ).rejects.toThrow(RelayError)
  })
  it('rejects (fail closed) when the wasm lookup itself throws', async () => {
    const getWasmHash = vi.fn(async () => {
      throw new Error('rpc down')
    })
    await expect(
      assertRelayableTransaction(depositTx(AGENT, 'revoke'), cfg({ getWasmHash }))
    ).rejects.toThrow(RelayError)
  })
  it('does NOT accept an allowlist-only match (agentAllowlist is scoped to token transfers, not agent actions)', async () => {
    await expect(
      assertRelayableTransaction(depositTx(AGENT, 'revoke'), {
        sdk: sdkAddr,
        agentAllowlist: AGENT, // present in the allowlist, but NOT wasm-pinned
      })
    ).rejects.toThrow(RelayError)
  })
})

describe('assertRelayableTransaction — token approve (SEP-41 revoke path)', () => {
  const args = (amount, spender, from = 'CWALLET') => [
    { __addr: from },
    { __addr: spender },
    { __amount: amount },
    { __u32: 1000 },
  ]
  const cfg = (over = {}) => ({
    sdk: sdkAddr,
    tokenAddr: TOKEN,
    routerAddrs: [ROUTER],
    accountWasmHash: SAK_WASM,
    getWasmHash: vi.fn(async () => SAK_WASM),
    ...over,
  })

  it('passes a zero-amount approve from the pinned smart-account wasm to an allowed router', async () => {
    await expect(
      assertRelayableTransaction(depositTx(TOKEN, 'approve', args(0n, ROUTER)), cfg())
    ).resolves.toBeUndefined()
  })
  it('rejects a positive-amount approval (never a generic/arbitrary approve)', async () => {
    await expect(
      assertRelayableTransaction(depositTx(TOKEN, 'approve', args(1n, ROUTER)), cfg())
    ).rejects.toThrow(RelayError)
  })
  it('rejects when spender is not an allowed router', async () => {
    await expect(
      assertRelayableTransaction(depositTx(TOKEN, 'approve', args(0n, 'CNOTAROUTER')), cfg())
    ).rejects.toThrow(RelayError)
  })
  it('rejects when from does not run the pinned smart-account wasm', async () => {
    const getWasmHash = vi.fn(async () => 'deadbeef'.repeat(8))
    await expect(
      assertRelayableTransaction(
        depositTx(TOKEN, 'approve', args(0n, ROUTER)),
        cfg({ getWasmHash })
      )
    ).rejects.toThrow(RelayError)
  })
  it('rejects when no smart-account wasm pin is configured (fail closed)', async () => {
    await expect(
      assertRelayableTransaction(
        depositTx(TOKEN, 'approve', args(0n, ROUTER)),
        cfg({ accountWasmHash: '' })
      )
    ).rejects.toThrow(RelayError)
  })
  it('rejects (fail closed) when the wasm lookup itself throws', async () => {
    const getWasmHash = vi.fn(async () => {
      throw new Error('rpc down')
    })
    await expect(
      assertRelayableTransaction(
        depositTx(TOKEN, 'approve', args(0n, ROUTER)),
        cfg({ getWasmHash })
      )
    ).rejects.toThrow(RelayError)
  })
  it('rejects a malformed approve argument schema', async () => {
    await expect(
      assertRelayableTransaction(
        depositTx(TOKEN, 'approve', [{ __addr: 'CWALLET' }, { __addr: ROUTER }]),
        cfg()
      )
    ).rejects.toThrow(RelayError)
  })
})

describe('assertRelayableTransaction — token transfer (F11 exit-leg-2 / partial-withdraw leg 2)', () => {
  const VALID_OWNER_G = 'GATALTGTWIOT6BUDBCZM3Q4OQ4BO2COLOAZ7IYSKPLC2PMSOPPGF5V56'
  const VALID_OWNER_C = MESSENGER
  it('passes a token transfer from an allowlisted agent to a G-owner recipient', async () => {
    const tx = depositTx(TOKEN, 'transfer', [
      { __addr: 'CAGENT' },
      { __addr: VALID_OWNER_G },
      { __amount: 10n },
    ])
    await expect(
      assertRelayableTransaction(tx, { sdk: sdkAddr, tokenAddr: TOKEN, agentAllowlist: 'CAGENT' })
    ).resolves.toBeUndefined()
  })
  it('rejects a token transfer from a G account (relayer is not a public gas faucet)', async () => {
    const tx = depositTx(TOKEN, 'transfer', [
      { __addr: 'GSOMEONE' },
      { __addr: VALID_OWNER_G },
      { __amount: 10n },
    ])
    await expect(
      assertRelayableTransaction(tx, { sdk: sdkAddr, tokenAddr: TOKEN, agentAllowlist: 'CAGENT' })
    ).rejects.toThrow(RelayError)
  })
  it('rejects a token transfer when tokenAddr is not configured (fail closed)', async () => {
    const tx = depositTx(TOKEN, 'transfer', [
      { __addr: 'CAGENT' },
      { __addr: VALID_OWNER_G },
      { __amount: 10n },
    ])
    await expect(
      assertRelayableTransaction(tx, { sdk: sdkAddr, agentAllowlist: 'CAGENT' })
    ).rejects.toThrow(RelayError)
  })
  it('rejects a non-allowlisted contract address (attacker custom account)', async () => {
    const tx = depositTx(TOKEN, 'transfer', [
      { __addr: 'CATTACKER' },
      { __addr: VALID_OWNER_G },
      { __amount: 10n },
    ])
    await expect(
      assertRelayableTransaction(tx, { sdk: sdkAddr, tokenAddr: TOKEN, agentAllowlist: 'CAGENT' })
    ).rejects.toThrow(RelayError)
  })
  it('rejects every transfer when the allowlist is empty and no wasm pin is set (fail closed)', async () => {
    const tx = depositTx(TOKEN, 'transfer', [
      { __addr: 'CAGENT' },
      { __addr: VALID_OWNER_G },
      { __amount: 10n },
    ])
    await expect(
      assertRelayableTransaction(tx, { sdk: sdkAddr, tokenAddr: TOKEN })
    ).rejects.toThrow(RelayError)
  })
  it('accepts a multi-entry allowlist, matching any listed agent (trims whitespace, ignores empty segments)', async () => {
    const tx = depositTx(TOKEN, 'transfer', [
      { __addr: 'CAGENT2' },
      { __addr: VALID_OWNER_G },
      { __amount: 10n },
    ])
    const list = ' CAGENT1 , CAGENT2 ,,CAGENT3 '
    await expect(
      assertRelayableTransaction(tx, { sdk: sdkAddr, tokenAddr: TOKEN, agentAllowlist: list })
    ).resolves.toBeUndefined()
  })
  it('rejects non-transfer/approve token functions', async () => {
    const tx = depositTx(TOKEN, 'burn', [{ __addr: 'CAGENT' }])
    await expect(
      assertRelayableTransaction(tx, { sdk: sdkAddr, tokenAddr: TOKEN })
    ).rejects.toThrow(RelayError)
  })
  it('sponsors a transfer from a NON-allowlisted agent whose wasm hash matches the pin', async () => {
    const tx = depositTx(TOKEN, 'transfer', [
      { __addr: 'CDYNAMIC' },
      { __addr: VALID_OWNER_G },
      { __amount: 10n },
    ])
    const getWasmHash = vi.fn(async () => AGENT_HASH)
    await expect(
      assertRelayableTransaction(tx, {
        sdk: sdkAddr,
        tokenAddr: TOKEN,
        agentWasmHashes: [AGENT_HASH],
        getWasmHash,
      })
    ).resolves.toBeUndefined()
    expect(getWasmHash).toHaveBeenCalledWith('CDYNAMIC')
  })
  it('rejects when the wasm hash does not match', async () => {
    const tx = depositTx(TOKEN, 'transfer', [
      { __addr: 'CEVIL' },
      { __addr: VALID_OWNER_G },
      { __amount: 10n },
    ])
    const getWasmHash = async () => 'deadbeef'.repeat(8)
    await expect(
      assertRelayableTransaction(tx, {
        sdk: sdkAddr,
        tokenAddr: TOKEN,
        agentWasmHashes: [AGENT_HASH],
        getWasmHash,
      })
    ).rejects.toThrow(RelayError)
  })
  it('env-allowlisted agent still passes WITHOUT a wasm lookup', async () => {
    const tx = depositTx(TOKEN, 'transfer', [
      { __addr: 'CDEMO' },
      { __addr: VALID_OWNER_G },
      { __amount: 10n },
    ])
    const getWasmHash = vi.fn()
    await expect(
      assertRelayableTransaction(tx, {
        sdk: sdkAddr,
        tokenAddr: TOKEN,
        agentAllowlist: 'CDEMO',
        agentWasmHashes: [AGENT_HASH],
        getWasmHash,
      })
    ).resolves.toBeUndefined()
    expect(getWasmHash).not.toHaveBeenCalled()
  })

  // ── new in Task 5: recipient + amount validation (partial-withdraw / F11-leg-2 hardening) ──
  it('rejects a non-positive transfer amount', async () => {
    const tx = depositTx(TOKEN, 'transfer', [
      { __addr: 'CAGENT' },
      { __addr: VALID_OWNER_G },
      { __amount: 0n },
    ])
    await expect(
      assertRelayableTransaction(tx, { sdk: sdkAddr, tokenAddr: TOKEN, agentAllowlist: 'CAGENT' })
    ).rejects.toThrow(RelayError)
  })
  it('rejects a transfer to a recipient that is neither a G account nor the pinned smart-account wasm', async () => {
    const tx = depositTx(TOKEN, 'transfer', [
      { __addr: 'CAGENT' },
      { __addr: VALID_OWNER_C },
      { __amount: 10n },
    ])
    const getWasmHash = vi.fn(async () => 'deadbeef'.repeat(8)) // never the pinned SAK_WASM
    await expect(
      assertRelayableTransaction(tx, {
        sdk: sdkAddr,
        tokenAddr: TOKEN,
        agentAllowlist: 'CAGENT', // from-check short-circuits on the allowlist, so only `to` is at stake
        accountWasmHash: SAK_WASM,
        getWasmHash,
      })
    ).rejects.toThrow(RelayError)
  })
  it('passes a transfer to a C recipient running the pinned VF smart-account wasm (passkey owner)', async () => {
    const tx = depositTx(TOKEN, 'transfer', [
      { __addr: 'CAGENT' },
      { __addr: VALID_OWNER_C },
      { __amount: 10n },
    ])
    const getWasmHash = vi.fn(async (addr) => (addr === VALID_OWNER_C ? SAK_WASM : null))
    await expect(
      assertRelayableTransaction(tx, {
        sdk: sdkAddr,
        tokenAddr: TOKEN,
        agentAllowlist: 'CAGENT',
        accountWasmHash: SAK_WASM,
        getWasmHash,
      })
    ).resolves.toBeUndefined()
  })

  it('rejects a malformed G-shaped recipient without trusting the G prefix', async () => {
    const tx = depositTx(TOKEN, 'transfer', [
      { __addr: 'CAGENT' },
      { __addr: 'GNOTAREALADDRESS' },
      { __amount: 10n },
    ])
    const getWasmHash = vi.fn()
    await expect(
      assertRelayableTransaction(tx, {
        sdk: sdkAddr,
        tokenAddr: TOKEN,
        agentAllowlist: 'CAGENT',
        accountWasmHash: SAK_WASM,
        getWasmHash,
      })
    ).rejects.toThrow(RelayError)
    expect(getWasmHash).not.toHaveBeenCalled()
  })

  it('rejects a malformed C-shaped recipient before any wasm lookup', async () => {
    const tx = depositTx(TOKEN, 'transfer', [
      { __addr: 'CAGENT' },
      { __addr: 'CNOTACONTRACT' },
      { __amount: 10n },
    ])
    const getWasmHash = vi.fn(async () => SAK_WASM)
    await expect(
      assertRelayableTransaction(tx, {
        sdk: sdkAddr,
        tokenAddr: TOKEN,
        agentAllowlist: 'CAGENT',
        accountWasmHash: SAK_WASM,
        getWasmHash,
      })
    ).rejects.toThrow(RelayError)
    expect(getWasmHash).not.toHaveBeenCalled()
  })
})

describe('assertRelayableTransaction - smart-account deploy sponsorship (SAK createWallet)', () => {
  it('passes a createContractV2 deploy of the pinned smart-account wasm', async () => {
    const tx = deployTx(SAK_WASM)
    await expect(
      assertRelayableTransaction(tx, { sdk: sdkAddr, accountWasmHash: SAK_WASM })
    ).resolves.toBeUndefined()
  })
  it('rejects a deploy of any other wasm (attacker contract gets no free deploy)', async () => {
    const tx = deployTx('deadbeef'.repeat(8))
    await expect(
      assertRelayableTransaction(tx, { sdk: sdkAddr, accountWasmHash: SAK_WASM })
    ).rejects.toThrow(RelayError)
  })
  it('rejects every deploy when no wasm hash is pinned (fail closed, default param)', async () => {
    const tx = deployTx(SAK_WASM)
    await expect(assertRelayableTransaction(tx, { sdk: sdkAddr })).rejects.toThrow(RelayError)
  })
  it('rejects a non-wasm executable (stellar-asset SAC deploy is not a smart account)', async () => {
    const tx = deployTx(SAK_WASM, 'contractExecutableStellarAsset')
    await expect(
      assertRelayableTransaction(tx, { sdk: sdkAddr, accountWasmHash: SAK_WASM })
    ).rejects.toThrow(RelayError)
  })
  it('still rejects V1 createContract (SAK posts V2 only - anything else stays closed)', async () => {
    const tx = deployTx(SAK_WASM)
    tx.operations[0].func.switch = () => ({ name: 'hostFunctionTypeCreateContract' })
    await expect(
      assertRelayableTransaction(tx, { sdk: sdkAddr, accountWasmHash: SAK_WASM })
    ).rejects.toThrow(RelayError)
  })
})

describe('assertRelayableTransaction - CCTP messenger deposit_for_burn', () => {
  const AGENT_HASH_V3 = '1fdbe175ddeb6d237a178c3c117b4e6c168122eec7d94f06a4b27ee4026efbe1'

  it('sponsors deposit_for_burn when from (args[0]) is a pinned agent_account wasm', async () => {
    const tx = depositTx(MESSENGER, 'deposit_for_burn', [{ __addr: 'CAGENTV3' }])
    const getWasmHash = vi.fn(async () => AGENT_HASH_V3)
    await expect(
      assertRelayableTransaction(tx, {
        sdk: sdkAddr,
        agentWasmHashes: [AGENT_HASH_V3],
        getWasmHash,
        messengerAddr: MESSENGER,
      })
    ).resolves.toBeUndefined()
    expect(getWasmHash).toHaveBeenCalledWith('CAGENTV3')
  })
  it('rejects deposit_for_burn when from runs a foreign (non-pinned) wasm', async () => {
    const tx = depositTx(MESSENGER, 'deposit_for_burn', [{ __addr: 'CFOREIGN' }])
    const getWasmHash = async () => 'deadbeef'.repeat(8)
    await expect(
      assertRelayableTransaction(tx, {
        sdk: sdkAddr,
        agentWasmHashes: [AGENT_HASH_V3],
        getWasmHash,
        messengerAddr: MESSENGER,
      })
    ).rejects.toThrow(RelayError)
  })
  it('rejects deposit_for_burn when the messenger env is unset (fail closed, default param)', async () => {
    const tx = depositTx(MESSENGER, 'deposit_for_burn', [{ __addr: 'CAGENTV3' }])
    // Falls through to the pinned-agent branch (does MESSENGER itself run a pinned wasm?) — a
    // real messenger contract never does, so getWasmHash(MESSENGER) here stands in for "no",
    // and the transaction still gets rejected because deposit_for_burn is not a relayable
    // pinned-agent function either.
    const getWasmHash = vi.fn(async () => null)
    await expect(
      assertRelayableTransaction(tx, {
        sdk: sdkAddr,
        agentWasmHashes: [AGENT_HASH_V3],
        getWasmHash,
      })
    ).rejects.toThrow(RelayError)
  })
  it('rejects any other function on the messenger contract (only deposit_for_burn is relayable)', async () => {
    const tx = depositTx(MESSENGER, 'deposit', [{ __addr: 'CAGENTV3' }])
    const getWasmHash = vi.fn(async () => AGENT_HASH_V3)
    await expect(
      assertRelayableTransaction(tx, {
        sdk: sdkAddr,
        agentWasmHashes: [AGENT_HASH_V3],
        getWasmHash,
        messengerAddr: MESSENGER,
      })
    ).rejects.toThrow(RelayError)
  })
  it('rejects deposit_for_burn from a wasm hash outside the pinned list, even with the messenger configured', async () => {
    const tx = depositTx(MESSENGER, 'deposit_for_burn', [{ __addr: 'CV1AGENT' }])
    const getWasmHash = async () => 'cafebabe'.repeat(8)
    await expect(
      assertRelayableTransaction(tx, {
        sdk: sdkAddr,
        agentWasmHashes: ['cafed00d'.repeat(8)],
        getWasmHash,
        messengerAddr: MESSENGER,
      })
    ).rejects.toThrow(RelayError)
  })
})

// ─────────────────── real XDR structures (built via @stellar/stellar-sdk, not mocks) ───────────────────
// A handful of round-tripped, genuinely-built Soroban operations — exercises the actual
// Address/scValToNative decode path the production handler uses, not just the fake sdkAddr above.

describe('assertRelayableTransaction — real XDR (round-tripped through the actual SDK)', () => {
  const RELAYER_G = 'GA2RIV5IILMNAL2U6ZT5RP5YVIAIN7MRDMAAVKAKUZYNTF2PIR7D2DFG'
  // Real, checksum-valid testnet strkeys (deployments/stellar-testnet.json) — the fake-fixture
  // constants above (ROUTER, EXIT_ROUTER, ...) are NOT valid strkeys and would fail `new Contract`.
  const REAL_ROUTER = 'CB675TTSFM6COTGHGB7K2I7IODPQ3HTHOTTTXU2LJHXXNGTS45NOTRSE'
  const REAL_EXIT_ROUTER = 'CDGDIPHBN3MSNURDX33IZBXXQTJPT7THAXSMVBAIOIXLOA6OF32IRS2J'
  const REAL_AGENT = MESSENGER // any valid C-strkey stands in for an agent address here

  async function realOp(build) {
    const mod = await import('@stellar/stellar-sdk')
    const { TransactionBuilder, Account, BASE_FEE } = mod
    const acct = new Account(RELAYER_G, '100')
    const tx = new TransactionBuilder(acct, { fee: BASE_FEE, networkPassphrase: PASS })
      .addOperation(build(mod))
      .setTimeout(30)
      .build()
    const back = TransactionBuilder.fromXDR(tx.toEnvelope().toXDR('base64'), PASS)
    return { inner: back, sdk: { Address: mod.Address, scValToNative: mod.scValToNative } }
  }

  it('passes a real router.grant operation with a well-formed schema', async () => {
    const { inner, sdk } = await realOp(({ Contract, Address, xdr, nativeToScVal }) =>
      new Contract(REAL_ROUTER).call(
        'grant',
        new Address(RELAYER_G).toScVal(),
        xdr.ScVal.scvVec([]),
        nativeToScVal(1000, { type: 'u32' }),
        xdr.ScVal.scvVec([])
      )
    )
    await expect(
      assertRelayableTransaction(inner, { sdk, routerAddrs: [REAL_ROUTER] })
    ).resolves.toBeUndefined()
  })

  it('rejects a real router.grant operation with an extra argument (schema mismatch)', async () => {
    const { inner, sdk } = await realOp(({ Contract, Address, xdr, nativeToScVal }) =>
      new Contract(REAL_ROUTER).call(
        'grant',
        new Address(RELAYER_G).toScVal(),
        xdr.ScVal.scvVec([]),
        nativeToScVal(1000, { type: 'u32' }),
        xdr.ScVal.scvVec([]),
        xdr.ScVal.scvVoid() // unexpected 5th argument
      )
    )
    await expect(
      assertRelayableTransaction(inner, { sdk, routerAddrs: [REAL_ROUTER] })
    ).rejects.toThrow(RelayError)
  })

  it('passes a real agent.revoke() operation on a pinned-wasm agent', async () => {
    const { inner, sdk } = await realOp(({ Contract }) => new Contract(REAL_AGENT).call('revoke'))
    await expect(
      assertRelayableTransaction(inner, {
        sdk,
        agentWasmHashes: [AGENT_HASH],
        getWasmHash: async () => AGENT_HASH,
      })
    ).resolves.toBeUndefined()
  })

  it('rejects a real exit_router.sweep operation whose to differs from owner', async () => {
    const { inner, sdk } = await realOp(({ Contract, Address, xdr }) =>
      new Contract(REAL_EXIT_ROUTER).call(
        'sweep',
        new Address(RELAYER_G).toScVal(),
        xdr.ScVal.scvVec([new Address(REAL_AGENT).toScVal()]),
        new Address(REAL_AGENT).toScVal() // to = an agent, not the owner
      )
    )
    await expect(
      assertRelayableTransaction(inner, {
        sdk,
        exitRouterAddr: REAL_EXIT_ROUTER,
        agentWasmHashes: [AGENT_HASH],
        getWasmHash: async () => AGENT_HASH,
      })
    ).rejects.toThrow(RelayError)
  })
})

// ─── Durable sponsor backstops (one D1 counter across isolates) ───

function sponsorD1({ migrated = true } = {}) {
  const sqlite = new DatabaseSync(':memory:')
  if (migrated) sqlite.exec(CROSS_MIGRATION)
  const d1 = {
    sqlite,
    prepare(sql) {
      return {
        bind(...params) {
          return {
            async first() {
              return sqlite.prepare(sql).get(...params)
            },
            async run() {
              return sqlite.prepare(sql).run(...params)
            },
          }
        },
      }
    },
  }
  return d1
}

function sponsorReq(db, { ip = '198.51.100.31' } = {}) {
  return {
    method: 'POST',
    headers: { origin: 'https://relay.test', 'cf-connecting-ip': ip },
    body: {},
    env: { VF_DB: db, NODE_ENV: 'production' },
  }
}

function sponsorRes() {
  return {
    statusCode: 200,
    headers: {},
    body: '',
    setHeader(k, v) {
      this.headers[k] = v
    },
    end(s) {
      this.body = s ?? ''
      return this
    },
  }
}

function retryAfterOf(res) {
  const raw = res.headers['Retry-After'] ?? res.headers['retry-after']
  return Number(raw)
}

describe('sponsor backstop (durable per-IP tier + global daily cap)', () => {
  const OLD_ENV = { ...process.env }
  afterEach(() => {
    process.env = { ...OLD_ENV }
    vi.restoreAllMocks()
  })

  it('freezes the per-IP tier: ≤15/min/IP on the stellar-relay bucket', () => {
    expect(STELLAR_RELAY_PER_IP_BUCKET).toBe('stellar-relay')
    expect(STELLAR_RELAY_PER_IP_MAX).toBeLessThanOrEqual(15)
    expect(STELLAR_RELAY_PER_IP_WINDOW_MS).toBe(60_000)
    // The global backstop is the binding treasury bound: 1000 submits/day ≈ 100 XLM/day.
    expect(STELLAR_RELAY_GLOBAL_BUCKET).toBe('stellar-relay:global')
    expect(STELLAR_RELAY_GLOBAL_KEY).toBe('__global__')
    expect(STELLAR_RELAY_GLOBAL_MAX).toBe(1000)
    expect(STELLAR_RELAY_GLOBAL_WINDOW_MS).toBe(24 * 60 * 60 * 1000)
  })

  it('allows sponsors under the global daily cap on a shared D1 counter', async () => {
    const db = sponsorD1()
    const now = 1_700_000_000_000
    for (const ip of ['198.51.100.31', '198.51.100.32']) {
      const res = sponsorRes()
      expect(await checkSponsorGlobalLimit(sponsorReq(db, { ip }), res, { now: () => now })).toBe(
        true
      )
    }
    // Both isolates converged on ONE global row with count 2.
    const row = db.sqlite
      .prepare(
        'SELECT request_count FROM vf_cross_rate_limits WHERE route_bucket = ? AND client_ip = ?'
      )
      .get(STELLAR_RELAY_GLOBAL_BUCKET, STELLAR_RELAY_GLOBAL_KEY)
    expect(row.request_count).toBe(2)
  })

  it('denies over the global cap with 503 + Retry-After (treasury bound)', async () => {
    const db = sponsorD1()
    const now = 1_700_000_000_000
    const windowStart =
      Math.floor(now / STELLAR_RELAY_GLOBAL_WINDOW_MS) * STELLAR_RELAY_GLOBAL_WINDOW_MS
    db.sqlite
      .prepare(
        'INSERT INTO vf_cross_rate_limits (route_bucket, client_ip, window_start_ms, request_count, updated_at_ms) VALUES (?,?,?,?,?)'
      )
      .run(
        STELLAR_RELAY_GLOBAL_BUCKET,
        STELLAR_RELAY_GLOBAL_KEY,
        windowStart,
        STELLAR_RELAY_GLOBAL_MAX,
        now
      )
    const res = sponsorRes()
    expect(await checkSponsorGlobalLimit(sponsorReq(db), res, { now: () => now })).toBe(false)
    expect(res.statusCode).toBe(503)
    expect(retryAfterOf(res)).toBeGreaterThanOrEqual(1)
    expect(JSON.parse(res.body)).toMatchObject({ error: 'Sponsor budget exhausted' })
  })

  it('fails closed without D1 in production and Pages (503 + Retry-After, no fallback)', async () => {
    for (const req of [
      // Pages request without the VF_DB binding.
      { method: 'POST', headers: { 'cf-connecting-ip': '198.51.100.33' }, env: {} },
      // Plain production runtime without any binding.
      {
        method: 'POST',
        headers: { 'x-real-ip': '198.51.100.34' },
        env: { NODE_ENV: 'production' },
      },
    ]) {
      const res = sponsorRes()
      expect(await checkSponsorGlobalLimit(req, res, { now: () => 1_700_000_000_000 })).toBe(false)
      expect(res.statusCode).toBe(503)
      expect(retryAfterOf(res)).toBeGreaterThanOrEqual(1)
    }
  })

  it('passes plain non-production development without D1 (per-IP memory fallback still applies)', async () => {
    delete process.env.VF_DB
    const res = sponsorRes()
    expect(
      await checkSponsorGlobalLimit(
        { method: 'POST', headers: { 'x-real-ip': '198.51.100.35' } },
        res,
        { now: () => 1_700_000_000_000 }
      )
    ).toBe(true)
  })

  it('fails closed when the rate-limit migration has not run', async () => {
    const db = sponsorD1({ migrated: false })
    const res = sponsorRes()
    expect(
      await checkSponsorGlobalLimit(sponsorReq(db), res, { now: () => 1_700_000_000_000 })
    ).toBe(false)
    expect(res.statusCode).toBe(503)
    expect(retryAfterOf(res)).toBeGreaterThanOrEqual(1)
  })

  it('fails closed on a malformed D1 row without leaking details', async () => {
    const db = {
      prepare: () => ({
        bind: () => ({
          first: async () => ({
            route_bucket: 'wrong-bucket',
            client_ip: STELLAR_RELAY_GLOBAL_KEY,
            window_start_ms: 0,
            request_count: 1,
            updated_at_ms: 1_700_000_000_000,
          }),
        }),
      }),
    }
    const res = sponsorRes()
    expect(
      await checkSponsorGlobalLimit(sponsorReq(db), res, { now: () => 1_700_000_000_000 })
    ).toBe(false)
    expect(res.statusCode).toBe(503)
    expect(res.body).not.toContain('wrong-bucket')
    expect(retryAfterOf(res)).toBeGreaterThanOrEqual(1)
  })
})
