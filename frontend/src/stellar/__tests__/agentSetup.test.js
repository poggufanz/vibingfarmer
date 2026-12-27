// agentSetup.test.js
import { describe, test, expect, vi, beforeEach } from 'vitest'
import { Account, Horizon, Keypair, scValToNative } from '@stellar/stellar-sdk'
vi.mock('../client.js', () => ({
  buildInvokeTx: vi.fn().mockResolvedValue({ tx: {}, xdr: 'UNSIGNED' }),
  buildCreateContractTx: vi
    .fn()
    .mockResolvedValue({ tx: {}, xdr: 'DEPLOY_UNSIGNED', contractAddress: 'CNEWAGENT' }),
  submitUserTx: vi.fn().mockResolvedValue({ hash: 'h1', status: 'SUCCESS' }),
  readContract: vi.fn().mockResolvedValue(null),
  rpcServer: vi.fn().mockResolvedValue({ getAccount: vi.fn() }),
}))
vi.mock('../walletKit.js', () => ({ signTxXdr: vi.fn().mockResolvedValue('SIGNED') }))
import {
  fundAgent,
  registryAuthorizeAgent,
  deployAgentForSession,
  WALLET_SIGN_TIMEOUT_MS,
} from '../agentSetup.js'
import { buildInvokeTx, buildCreateContractTx, submitUserTx, readContract, rpcServer } from '../client.js'
import { signTxXdr } from '../walletKit.js'
import {
  SOROBAN_AGENT_WASM_HASH,
  SOROBAN_ACTIVE_VAULT_ADDRESS,
  SOROBAN_REGISTRY_ADDRESS,
  SOROBAN_TOKEN_ADDRESS,
  TX_TIMEBOUND_SECONDS,
} from '../config.js'

describe('tx timebound vs wallet sign window', () => {
  // The bug this pins: the timebound was 60s while the wallet path granted 120s to sign. The
  // clock starts at BUILD time, so a user who read the popup submitted a txTooLate — which the
  // relay fallback then reported as a balance error. Any future edit that lets the timebound
  // drop back under the sign window resurrects it, so fail here instead of in a demo.
  test('timebound outlives the sign window plus build round-trips', () => {
    const signWindowSec = WALLET_SIGN_TIMEOUT_MS / 1000
    expect(TX_TIMEBOUND_SECONDS).toBeGreaterThan(signWindowSec)
    // Build spends getAccount + getLatestLedger + simulate + prepare before the popup opens.
    expect(TX_TIMEBOUND_SECONDS - signWindowSec).toBeGreaterThanOrEqual(60)
  })
})

beforeEach(() => {
  vi.clearAllMocks()
  // Full reset: the timeout test swaps in a never-resolving signTxXdr implementation — without
  // mockReset it would leak into every later test (clearAllMocks keeps implementations).
  signTxXdr.mockReset()
  signTxXdr.mockResolvedValue('SIGNED')
  submitUserTx.mockReset()
  submitUserTx.mockResolvedValue({ hash: 'h1', status: 'SUCCESS' })
  readContract.mockReset()
  readContract.mockResolvedValue(null)
  rpcServer.mockReset()
  rpcServer.mockResolvedValue({ getAccount: vi.fn() })
})

describe('fundAgent', () => {
  test('signs the token.transfer(owner → agent) with the user wallet and submits it', async () => {
    const r = await fundAgent({ owner: 'GUSER', agentAddress: 'CAGENT', amount: 50_000_000n })
    expect(buildInvokeTx).toHaveBeenCalledTimes(1)
    expect(buildInvokeTx.mock.calls[0][0]).toMatchObject({
      source: 'GUSER',
      contract: SOROBAN_TOKEN_ADDRESS,
      method: 'transfer',
    })
    expect(signTxXdr).toHaveBeenCalledWith('UNSIGNED')
    expect(submitUserTx).toHaveBeenCalledWith(expect.objectContaining({ signedXdr: 'SIGNED' }))
    expect(r.status).toBe('SUCCESS')
  })

  test('throws when the funding tx does not confirm (silent PENDING would doom the deposit)', async () => {
    submitUserTx.mockResolvedValueOnce({ hash: 'h2', status: 'PENDING' })
    await expect(fundAgent({ owner: 'GUSER', agentAddress: 'CAGENT', amount: 1n })).rejects.toThrow(
      /funding was not confirmed: PENDING/
    )
  })

  test('checks the token SAC name for a classic asset trustline before building the transfer, forwarding server', async () => {
    const server = { tag: 'rpc' }
    await fundAgent({ owner: 'GUSER', agentAddress: 'CAGENT', amount: 1n, server })
    expect(readContract).toHaveBeenCalledTimes(1)
    expect(readContract).toHaveBeenCalledWith(
      expect.objectContaining({
        contract: SOROBAN_TOKEN_ADDRESS,
        method: 'name',
        server,
      })
    )
    expect(readContract).not.toHaveBeenCalledWith(
      expect.objectContaining({ method: 'underlying_asset' })
    )
    expect(readContract.mock.invocationCallOrder[0]).toBeLessThan(
      buildInvokeTx.mock.invocationCallOrder[0]
    )
  })

  test.each(['native', 'XLM', 'USDC', 'USDC:not-a-valid-issuer', 'USDC:GINVALID'])(
    'skips trustline setup for non-classic SAC name %s',
    async (tokenName) => {
      readContract.mockResolvedValueOnce(tokenName)
      const loadSpy = vi.spyOn(Horizon.Server.prototype, 'loadAccount')
      try {
        await fundAgent({ owner: 'GUSER', agentAddress: 'CAGENT', amount: 1n })
        expect(loadSpy).not.toHaveBeenCalled()
        expect(buildInvokeTx).toHaveBeenCalledTimes(1)
      } finally {
        loadSpy.mockRestore()
      }
    }
  )

  test('propagates a token name() read failure instead of skipping the trustline check', async () => {
    readContract.mockRejectedValueOnce(new Error('rpc down'))
    await expect(
      fundAgent({ owner: 'GUSER', agentAddress: 'CAGENT', amount: 1n })
    ).rejects.toThrow(/rpc down/i)
    expect(buildInvokeTx).not.toHaveBeenCalled()
  })

  test('propagates a Horizon loadAccount failure during the trustline check', async () => {
    readContract.mockResolvedValueOnce(`USDC:${Keypair.random().publicKey()}`)
    const loadSpy = vi
      .spyOn(Horizon.Server.prototype, 'loadAccount')
      .mockRejectedValueOnce(new Error('horizon down'))
    try {
      await expect(
        fundAgent({ owner: 'GUSER', agentAddress: 'CAGENT', amount: 1n })
      ).rejects.toThrow(/horizon down/i)
    } finally {
      loadSpy.mockRestore()
    }
  })

  test('signs a trustline creation through the shared timeout-capped wallet path', async () => {
    vi.useFakeTimers()
    try {
      readContract.mockResolvedValueOnce(`USDC:${Keypair.random().publicKey()}`)
      const loadSpy = vi
        .spyOn(Horizon.Server.prototype, 'loadAccount')
        .mockResolvedValueOnce({ balances: [] })
      const owner = Keypair.random().publicKey()
      rpcServer.mockResolvedValueOnce({
        getAccount: vi.fn(async () => new Account(owner, '1')),
      })
      let signStarted
      const signCalled = new Promise((resolve) => {
        signStarted = resolve
      })
      signTxXdr.mockImplementation(() => {
        signStarted()
        return new Promise(() => {})
      })
      const request = fundAgent({ owner, agentAddress: 'CAGENT', amount: 1n })
      const assertion = expect(request).rejects.toThrow(
        /trustline.*timed out|timed out.*trustline/i
      )
      await signCalled
      await vi.advanceTimersByTimeAsync(120_001)
      await assertion
      expect(buildInvokeTx).not.toHaveBeenCalled()
      loadSpy.mockRestore()
    } finally {
      vi.useRealTimers()
    }
  })

  test('rejects after 120s when the wallet signature never resolves (no infinite hang)', async () => {
    vi.useFakeTimers()
    try {
      signTxXdr.mockImplementation(() => new Promise(() => {})) // signature dismissed / wallet stuck
      const p = fundAgent({ owner: 'GUSER', agentAddress: 'CAGENT', amount: 1n })
      const assertion = expect(p).rejects.toThrow(/timed out after 120 seconds/)
      await vi.advanceTimersByTimeAsync(120_001)
      await assertion
      expect(submitUserTx).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('registryAuthorizeAgent (optional record-keeping - off the critical path)', () => {
  test('signs Registry.authorize with the user wallet and status-checks the submit', async () => {
    const r = await registryAuthorizeAgent({
      owner: 'GUSER',
      agentAddress: 'CAGENT',
    })
    expect(buildInvokeTx).toHaveBeenCalledTimes(1)
    expect(buildInvokeTx.mock.calls[0][0]).toMatchObject({
      source: 'GUSER',
      contract: SOROBAN_REGISTRY_ADDRESS,
      method: 'authorize',
      // Hardened registry derives every record field from agent.scope_of() —
      // the caller supplies ONLY the agent address, nothing forgeable.
      args: [{ addr: 'CAGENT' }],
    })
    expect(r.status).toBe('SUCCESS')
  })

  test('forwards the server to the trustline name() check and propagates RPC failures', async () => {
    const server = { tag: 'rpc' }
    readContract.mockRejectedValueOnce(new Error('rpc down'))
    await expect(
      registryAuthorizeAgent({ owner: 'GUSER', agentAddress: 'CAGENT', server })
    ).rejects.toThrow(/rpc down/i)
    expect(readContract).toHaveBeenCalledTimes(1)
    expect(readContract).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'name', server })
    )
    expect(readContract).not.toHaveBeenCalledWith(
      expect.objectContaining({ method: 'underlying_asset' })
    )
    expect(buildInvokeTx).not.toHaveBeenCalled()
  })

  test('throws when the authorize tx does not confirm', async () => {
    submitUserTx.mockResolvedValueOnce({ hash: 'h3', status: 'FAILED' })
    await expect(
      registryAuthorizeAgent({
        owner: 'GUSER',
        agentAddress: 'CAGENT',
      })
    ).rejects.toThrow(/authorization was not confirmed: FAILED/)
  })
})

describe('deployAgentForSession (Option B: fresh agent per run)', () => {
  // Real strkeys — the scope/constructor args are REALLY encoded (only the tx build is faked).
  const OWNER = 'GCIOUP4UJAAFDBJNP5DY5CFJHBLEKGLHZ5E2AYRIIQ5VOZFVSTPRYHNS'
  const rawPublicKey = new Uint8Array(32).fill(7)
  const sessionKey = { rawPublicKey, publicKey: 'GSESSION' }

  test('builds the __constructor args: owner, session pubkey, AgentScope struct, router=None', async () => {
    await deployAgentForSession({
      owner: OWNER,
      sessionKey,
      cap: 50_0000000n,
      periodDuration: 86400,
      expiry: 4000000000,
    })
    expect(buildCreateContractTx).toHaveBeenCalledTimes(1)
    const call = buildCreateContractTx.mock.calls[0][0]
    // Deploy source = the connected user wallet; wasm = the already-uploaded agent_account hash.
    expect(call.source).toBe(OWNER)
    expect(call.wasmHash).toBe(SOROBAN_AGENT_WASM_HASH)
    expect(call.constructorArgs).toHaveLength(4)
    const [ownerArg, signerArg, scopeArg, routerArg] = call.constructorArgs
    expect(ownerArg).toEqual({ addr: OWNER })
    // The EXACT run session pubkey is pinned as the account signer — the whole point of Option B.
    expect(signerArg.bytes32).toBe(rawPublicKey)
    // Direct (non-router) deploy passes Option::None for the 4th ctor arg — a bare ScVal Void.
    expect(routerArg.switch().name).toBe('scvVoid')
    const scope = scValToNative(scopeArg)
    // v3 AgentScope (soroban/contracts/agent_account/src/types.rs): vault -> target, plus
    // kind/mint_recipient/destination_domain (Bridge-only fields, harmless zero/Deposit for this
    // Deposit-kind legacy deploy — mirrors grantFreshAgents' AgentInit for the same kind).
    expect(scope).toEqual({
      owner: OWNER,
      target: SOROBAN_ACTIVE_VAULT_ADDRESS,
      token: SOROBAN_TOKEN_ADDRESS,
      kind: 0,
      mint_recipient: Buffer.alloc(32),
      destination_domain: 0,
      cap_per_period: 50_0000000n,
      period_duration: 86400n,
      spent_in_period: 0n,
      period_start: 0n,
      expiry: 4000000000n,
      revoked: false,
    })
    expect(scope.vault).toBeUndefined()
  })

  test('signs the deploy with the user wallet, submits it, and returns the fresh agent address', async () => {
    const addr = await deployAgentForSession({
      owner: OWNER,
      sessionKey,
      cap: 10_0000000n,
      expiry: 4000000000,
    })
    expect(signTxXdr).toHaveBeenCalledWith('DEPLOY_UNSIGNED')
    expect(submitUserTx).toHaveBeenCalledWith(expect.objectContaining({ signedXdr: 'SIGNED' }))
    expect(addr).toBe('CNEWAGENT')
  })

  test('throws when the deploy tx does not confirm (never hands back a dead address)', async () => {
    submitUserTx.mockResolvedValueOnce({ hash: 'h2', status: 'PENDING' })
    await expect(
      deployAgentForSession({ owner: OWNER, sessionKey, cap: 1n, expiry: 4000000000 })
    ).rejects.toThrow(/deployment was not confirmed: PENDING/)
  })
})
