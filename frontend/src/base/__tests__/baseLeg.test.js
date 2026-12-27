import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../deploymentFacts.js', async () => {
  const { HARDENED_BASE_DEPLOYMENT_FIXTURE } = await import('../hardenedDeployment.fixture.js')
  return { RECORDED_BASE_DEPLOYMENT: HARDENED_BASE_DEPLOYMENT_FIXTURE }
})

import { executeBaseLeg } from '../../orchestrator/baseLeg.js'
import { buildDispatchReceipt } from '../../strategy/dispatchSummary.js'

const KERNEL = '0x0000000000000000000000000000000000000AA1'
const BRIDGE_AGENT = 'CBRIDGEAGENT'
const STELLAR_OWNER = 'GUSER'
const MANDATE_ID = '11'.repeat(16)
const SESSION = '0x0000000000000000000000000000000000000BB2'
const USER_OP_HASH = `0x${'33'.repeat(32)}`
const TX_HASH = `0x${'44'.repeat(32)}`

const activeEvidence = (overrides = {}) => ({
  version: 3,
  mandateId: MANDATE_ID,
  stellarOwner: STELLAR_OWNER,
  sessionKeyAddress: SESSION,
  kernelAddress: KERNEL,
  relayerOrigin: 'https://relayer.example',
  validUntilSeconds: 9_999_999_999,
  status: 'active',
  bindingId: 'binding-1',
  bindingHash: '66'.repeat(32),
  reasonCodes: [],
  expected: {
    chainId: 84532,
    owner: STELLAR_OWNER,
    kernelAddress: KERNEL.toLowerCase(),
    sessionKeyAddress: SESSION.toLowerCase(),
  },
  observed: {
    blockNumber: '101',
    blockHash: `0x${'ab'.repeat(32)}`,
    blockTime: 2_000_000_000,
    implementation: '0x0000000000000000000000000000000000000CC3',
    permission: { digest: 'permission-digest' },
    activation: {
      userOpHash: USER_OP_HASH,
      txHash: TX_HASH,
      activatedAt: 2_000_000_000,
    },
  },
  checks: {
    chain: true,
    owner: true,
    kernel: true,
    session: true,
    permission: true,
    policy: true,
    binding: true,
    origin: true,
    implementation: true,
    freshness: true,
    reconstruction: true,
    activation: true,
  },
  ...overrides,
})

const storedMandate = (overrides = {}) => activeEvidence(overrides)

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const okDeps = () => ({
  readStoredMandate: vi.fn(() => storedMandate()),
  getMandateStatus: vi.fn().mockResolvedValue(activeEvidence()),
  makePublicClient: vi.fn(() => ({})),
  runFarmFlow: vi.fn(async ({ allocations, bindingId, runId }) => ({
    burnHash: 'BURN',
    jobId: 'job-1',
    finalStatus: 'done',
    associationDelivery: { complete: true, blocked: false },
    evidenceDelivery: { complete: true, blocked: false },
    allocations: allocations.map((allocation) => ({
      allocationId: allocation.allocationId,
      bindingId,
      executionId: `${runId}:exec:${allocation.allocationId}`,
      childId: 'job-1',
      userOpHash: `0x${'11'.repeat(32)}`,
      mintTxHash: `0x${'22'.repeat(32)}`,
      depositTxHash: `0x${'33'.repeat(32)}`,
      recoveryVersion: 1,
      success: true,
      finalStatus: 'done',
      custody: { location: 'base', confirmed: true, checkedAt: 1 },
    })),
  })),
  estimateMinShares: vi.fn(async () => 98505000n),
  runAgentPull: vi.fn().mockResolvedValue({ hash: 'HPULL', status: 'SUCCESS' }),
  runAgentBurn: vi.fn().mockResolvedValue({ burnHash: 'HBURNAGENT' }),
})

const baseVaults = [
  { address: '0x389250872044368759D3db5C09b2706A6628d4e0', allocation: 1, expected_apy: 5.1 },
]

const poisonedRecoveryEvidence = () => ({
  action: 'resume-job',
  jobId: 'JOB-SECURITY',
  secretKey: 'LEAK-SECRET-KEY',
  signerSecretKey: 'LEAK-SIGNER-SECRET-KEY',
  sessionKeyMaterial: { bytes: 'LEAK-SESSION-MATERIAL' },
  SeCrEtKeY: 'LEAK-MIXED-CASE',
  steps: [
    { label: 'safe-step-one', SECRETkey: 'LEAK-ARRAY-ONE' },
    { note: 'safe-step-two', SessionKEYMaterial: 'LEAK-ARRAY-TWO' },
    { signerSecretKey: 'LEAK-ARRAY-ONLY' },
  ],
})

const run = (overrides = {}) =>
  executeBaseLeg({
    connectedAddress: 'GUSER',
    bridgeAgentAddress: BRIDGE_AGENT,
    bridgeSessionKey: { rawPublicKey: new Uint8Array(32).fill(7), sign: vi.fn() },
    kernelAddress: KERNEL,
    baseVaults,
    totalAmount: 100,
    onEvent: vi.fn(),
    deps: okDeps(),
    ...overrides,
  })

describe('executeBaseLeg — grant-covered burn (Task 7 rework: no ceremony, no second grant)', () => {
  beforeEach(() => vi.clearAllMocks())

  it('happy path: re-validates the stored mandate, quotes, pulls + burns via the bridge agent session key', async () => {
    const deps = okDeps()
    const out = await run({ deps })
    expect(out).toMatchObject({
      success: true,
      burnHash: 'BURN',
      jobId: 'job-1',
      finalStatus: 'done',
      baseAccount: KERNEL,
    })
    // VF Wallet Task 6: the owner-scoped mandate lookup + the relayer confirmation both carry the
    // binding (stellarOwner, kernelAddress), not just the bare approval blob.
    expect(deps.readStoredMandate).toHaveBeenCalledWith(STELLAR_OWNER)
    expect(deps.getMandateStatus).toHaveBeenCalledTimes(1)
    expect(deps.getMandateStatus).toHaveBeenCalledWith(MANDATE_ID, {
      stellarOwner: STELLAR_OWNER,
      kernelAddress: KERNEL,
    })
    expect(deps.estimateMinShares).toHaveBeenCalledTimes(1)
    expect(deps.runFarmFlow).toHaveBeenCalledWith(
      expect.objectContaining({ mandateId: MANDATE_ID })
    )
    expect(deps.runFarmFlow.mock.calls[0][0]).not.toHaveProperty('serializedApproval')
  })

  it('keys every emitted event with the canonical bridge allocationId (Task 13, decision log #22 obligation C)', async () => {
    // Before this fix, farm-*/baseleg-* events carried no allocationId at all (orchestrator.js
    // forwards its onEvent to executeBaseLeg unwrapped, and executeBaseLeg forwarded it to
    // runFarmFlow unmodified) -- a bridge lane's flowState.js BASE_JOB_UPDATED custody entry
    // could never be keyed. The canonical form matches planModel.js's own
    // allocationId(runId, 'bridge', 'base').
    const deps = okDeps()
    deps.runFarmFlow = vi.fn(async ({ onEvent: farmOnEvent }) => {
      farmOnEvent('farm-burn-started', { address: 'GUSER', amountUnits: 1_000_000n })
      farmOnEvent('farm-completed', { jobId: 'job-1', status: 'done' })
      return { burnHash: 'BURN', jobId: 'job-1', finalStatus: 'done' }
    })
    const events = []
    const onEvent = (name, data) => events.push({ name, data })
    await run({ deps, runId: 'run-42', onEvent })
    expect(events.length).toBeGreaterThan(0)
    expect(events.every((e) => e.data.allocationId === 'run-42:bridge:base')).toBe(true)
    // Every leg-level event unambiguously belongs to the plan's single bridge allocation
    // (orchestrator.js's VF_MULTIPLE_BRIDGE_AGENTS guard) -- baseleg-owner/baseleg-mandate
    // (this file's own safeEmit calls) and farm-* (forwarded from runFarmFlow) both get it.
    expect(events.some((e) => e.name === 'baseleg-owner')).toBe(true)
    expect(events.some((e) => e.name === 'farm-burn-started')).toBe(true)
    expect(events.some((e) => e.name === 'farm-completed')).toBe(true)
  })

  it('falls back to the same "unrun" runId placeholder planModel.js uses when no runId is supplied', async () => {
    const deps = okDeps()
    const events = []
    const onEvent = (name, data) => events.push({ name, data })
    await run({ deps, onEvent }) // no runId override
    expect(events[0].data.allocationId).toBe('unrun:bridge:base')
  })

  it('keeps the public session key address in baseleg-mandate evidence without leaking key material', async () => {
    const deps = okDeps()
    const events = []
    await run({ deps, onEvent: (name, data) => events.push({ name, data }) })
    const mandateEvent = events.find((event) => event.name === 'baseleg-mandate')
    expect(mandateEvent.data).toMatchObject({
      sessionKeyAddress: SESSION,
      validUntilSeconds: 9_999_999_999,
      reused: true,
    })
    expect(JSON.stringify(events)).not.toMatch(/sessionPrivateKey|sessionKeyMaterial|rawPublicKey/)
  })

  it('threads bridgeAgentAddress through to runFarmFlow (postFarm wire field, recovery handle)', async () => {
    const deps = okDeps()
    await run({ deps })
    expect(deps.runFarmFlow).toHaveBeenCalledWith(
      expect.objectContaining({ bridgeAgentAddress: BRIDGE_AGENT })
    )
  })

  it('returns durable run and child-allocation custody evidence without returning the session key', async () => {
    const deps = okDeps()
    const childVaults = [
      {
        ...baseVaults[0],
        allocationId: 'run-8:bridge:base-a',
        allocationAmount: { token: 'USDC', units: '100000000', decimals: 6 },
      },
    ]
    const out = await run({
      deps,
      runId: 'run-8',
      grantTxHash: 'grant-8',
      baseVaults: childVaults,
    })

    expect(deps.runFarmFlow).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: 'run-8',
        grantTxHash: 'grant-8',
        bridgeAgentAddress: BRIDGE_AGENT,
      })
    )
    expect(out).toMatchObject({
      success: true,
      runId: 'run-8',
      grantTxHash: 'grant-8',
      bridgeAgentAddress: BRIDGE_AGENT,
      kernelAddress: KERNEL,
      allocations: [
        expect.objectContaining({
          allocationId: 'run-8:bridge:base-a',
          burnHash: 'BURN',
          jobId: 'job-1',
          finalStatus: 'done',
          custody: { location: 'base', confirmed: true, checkedAt: 1 },
        }),
      ],
    })
    expect(JSON.stringify(out)).not.toContain('rawPublicKey')
    expect(JSON.stringify(out)).not.toContain('sessionKey')
  })

  it('returns the exact Agent Index five-field identity supplied by completed child evidence', async () => {
    const bindingId = '0123456789abcdef0123456789abcdef'
    const childId = 'abcdef0123456789abcdef0123456789'
    const allocationId = 'run-identity:bridge:aave-v3'
    const deps = okDeps()
    deps.readStoredMandate.mockReturnValue(storedMandate({ bindingId }))
    deps.getMandateStatus.mockResolvedValue(
      activeEvidence({
        bindingId,
        expected: { ...activeEvidence().expected, bindingId },
      })
    )
    deps.runFarmFlow.mockImplementation(async ({ allocations, runId }) => ({
      burnHash: 'BURN',
      jobId: childId,
      finalStatus: 'done',
      associationDelivery: { complete: true, blocked: false },
      evidenceDelivery: { complete: true, blocked: false },
      allocations: allocations.map((allocation) => ({
        allocationId: allocation.allocationId,
        bindingId,
        executionId: `${runId}:exec:${allocation.allocationId}`,
        childId,
        userOpHash: `0x${'11'.repeat(32)}`,
        mintTxHash: `0x${'22'.repeat(32)}`,
        depositTxHash: `0x${'33'.repeat(32)}`,
        recoveryVersion: 7,
        success: true,
        finalStatus: 'done',
        custody: { location: 'base', confirmed: true, checkedAt: 1 },
      })),
    }))

    const out = await run({
      deps,
      runId: 'run-identity',
      baseVaults: [
        {
          ...baseVaults[0],
          allocationId,
          allocationAmount: { token: 'USDC', units: '100000000', decimals: 6 },
        },
      ],
    })

    expect(out.allocations[0].identity).toEqual({
      networkId: 'stellar-testnet',
      bindingId,
      executionId: `run-identity:exec:${allocationId}`,
      allocationId,
      childId,
    })
  })

  it('[F] carries a failed child bridge, kernel, job, attestation, and recovery evidence through the receipt without a key', async () => {
    const deps = okDeps()
    const allocationId = 'run-f-real:bridge:pool-a'
    deps.runFarmFlow.mockResolvedValue({
      success: false,
      stage: 'attestation',
      error: 'base_farm_unavailable',
      burnHash: 'BURN-F',
      jobId: 'JOB-F',
      finalStatus: 'error',
      attestation: { status: 'rejected' },
      recovery: {
        action: 'resume-job',
        jobId: 'JOB-F',
        sessionPrivateKey: '0xNESTED-SECRET',
        bridgeSessionKey: { secret: 'SBRIDGE-NESTED' },
      },
      allocations: [
        {
          allocationId,
          success: false,
          error: 'attestation rejected',
          finalStatus: 'error',
          attestation: { status: 'rejected' },
          recovery: {
            action: 'resume-job',
            jobId: 'JOB-F',
            sessionPrivateKey: '0xNESTED-SECRET',
            bridgeSessionKey: { secret: 'SBRIDGE-NESTED' },
          },
          custody: { location: 'in-transit', confirmed: true, checkedAt: 606 },
          bridgeAgentAddress: 'CUNTRUSTED',
          kernelAddress: '0xUNTRUSTED',
          sessionPrivateKey: '0xSECRET',
        },
      ],
    })
    const out = await run({
      deps,
      runId: 'run-f-real',
      grantTxHash: 'GRANT-F',
      baseVaults: [
        {
          ...baseVaults[0],
          allocationId,
          allocationAmount: { token: 'USDC', units: '100000000', decimals: 6 },
          amountBaseUnits: 100000000n,
        },
      ],
    })
    const receipt = buildDispatchReceipt({
      plan: {
        runId: 'run-f-real',
        planFingerprint: 'PLAN-F',
        agents: [
          {
            allocationId: 'run-f-real:bridge',
            kind: 'bridge',
            allocation: { token: 'STELLAR-USDC', units: '1000000000', decimals: 7 },
            children: [
              {
                allocationId,
                allocation: { token: 'USDC', units: '100000000', decimals: 6 },
              },
            ],
          },
        ],
      },
      permission: { mode: 'fresh', txHash: 'GRANT-F' },
      branches: { base: { status: 'failed', results: out.allocations } },
    })
    const failed = receipt.allocations[0]

    expect(out.success).toBe(false)
    expect(failed).toMatchObject({
      executionStatus: 'failed',
      error: 'base_farm_unavailable',
      custody: { location: 'in-transit', confirmed: true, checkedAt: 606 },
      evidence: {
        bridgeAgentAddress: BRIDGE_AGENT,
        kernelAddress: KERNEL,
        jobId: 'JOB-F',
        attestation: { status: 'rejected' },
        recovery: { action: 'resume-job', jobId: 'JOB-F' },
      },
    })
    expect(JSON.stringify({ out, receipt })).not.toMatch(
      /sessionPrivateKey|bridgeSessionKey|0xSECRET|0xNESTED-SECRET|SBRIDGE-NESTED|CUNTRUSTED|0xUNTRUSTED/
    )
  })

  it('[Security] strips every nested secret-key variant from Base child, branch, and receipt evidence', async () => {
    const deps = okDeps()
    const allocationId = 'run-security:bridge:pool-a'
    deps.runFarmFlow.mockResolvedValue({
      success: false,
      stage: 'attestation',
      error: 'attestation rejected',
      burnHash: 'BURN-SECURITY',
      jobId: 'JOB-SECURITY',
      finalStatus: 'error',
      recovery: poisonedRecoveryEvidence(),
      allocations: [
        {
          allocationId,
          success: false,
          error: 'attestation rejected',
          finalStatus: 'error',
          recovery: poisonedRecoveryEvidence(),
          custody: { location: 'in-transit', confirmed: true, checkedAt: 707 },
        },
      ],
    })
    const out = await run({
      deps,
      runId: 'run-security',
      grantTxHash: 'GRANT-SECURITY',
      baseVaults: [
        {
          ...baseVaults[0],
          allocationId,
          allocationAmount: { token: 'USDC', units: '100000000', decimals: 6 },
          amountBaseUnits: 100000000n,
        },
      ],
    })
    const receipt = buildDispatchReceipt({
      plan: {
        runId: 'run-security',
        planFingerprint: 'PLAN-SECURITY',
        agents: [
          {
            allocationId: 'run-security:bridge',
            kind: 'bridge',
            allocation: { token: 'STELLAR-USDC', units: '1000000000', decimals: 7 },
            children: [
              {
                allocationId,
                allocation: { token: 'USDC', units: '100000000', decimals: 6 },
              },
            ],
          },
        ],
      },
      permission: { mode: 'fresh', txHash: 'GRANT-SECURITY' },
      branches: { base: { status: 'failed', results: out.allocations } },
    })
    const childRecovery = out.allocations[0].recovery
    const branchRecovery = receipt.branches.base.results[0].evidence.recovery
    const allocationRecovery = receipt.allocations[0].evidence.recovery

    expect(childRecovery).toEqual({
      action: 'resume-job',
      jobId: 'JOB-SECURITY',
      steps: [{ label: 'safe-step-one' }, { note: 'safe-step-two' }],
    })
    expect(branchRecovery).toEqual(childRecovery)
    expect(allocationRecovery).toEqual(childRecovery)
    expect(JSON.stringify({ out, receipt })).not.toMatch(
      /LEAK-|secretKey|signerSecretKey|sessionKeyMaterial/i
    )
  })

  // Production mutation caught: resolved/rejected farm dependencies used to copy their message
  // verbatim into Base-leg results, child errors, and UI events.
  it('[Task 13] uses a fixed local code when a farm dependency returns a poisoned error', async () => {
    const sentinel = 'capability-bearer-cookie-privatekey-sentinel'
    const deps = okDeps()
    deps.runFarmFlow.mockResolvedValue({
      success: false,
      stage: 'farm',
      error: sentinel,
      burnHash: 'BURN',
      jobId: 'job-failed',
      finalStatus: 'error',
      allocations: [],
    })
    const events = []
    const out = await run({ deps, onEvent: (name, data) => events.push({ name, data }) })

    expect(out.error).toBe('base_farm_unavailable')
    expect(out.allocations.every((child) => child.error !== sentinel)).toBe(true)
    expect(JSON.stringify({ out, events })).not.toContain(sentinel)
  })

  it('[Task 13] never lets association delivery stand in for missing child evidence delivery', async () => {
    const deps = okDeps()
    const allocationId = 'run-evidence:bridge:aave-v3'
    const completed = await deps.runFarmFlow({
      allocations: [{ allocationId }],
      bindingId: 'binding-1',
      runId: 'run-evidence',
    })
    deps.runFarmFlow.mockClear()
    deps.runFarmFlow.mockResolvedValue({
      ...completed,
      associationDelivery: { complete: true, blocked: false },
      evidenceDelivery: { complete: false, blocked: false },
    })

    const out = await run({
      deps,
      runId: 'run-evidence',
      baseVaults: [{ ...baseVaults[0], allocationId, amountBaseUnits: 100_000_000n }],
    })

    expect(out.success).toBe(false)
    expect(out.allocations.every((child) => child.success === false)).toBe(true)
  })

  it('uses reviewed child bigint units directly for a permissioned bridge, never totalAmount float math', async () => {
    const deps = okDeps()
    const out = await run({
      deps,
      totalAmount: 0,
      baseVaults: [
        {
          ...baseVaults[0],
          allocationId: 'run-exact:bridge:pool-a',
          allocationAmount: { token: 'USDC', units: '123456789', decimals: 6 },
          amountBaseUnits: 123456789n,
          allocation: 1,
        },
      ],
    })
    expect(out.success).toBe(true)
    expect(deps.runFarmFlow).toHaveBeenCalledWith(
      expect.objectContaining({ burnUnits7: 1234567890n })
    )
  })

  it('no bridgeAgentAddress -> settled failure at stage "mandate", never throws', async () => {
    const out = await run({ bridgeAgentAddress: null })
    expect(out).toMatchObject({ success: false, stage: 'mandate' })
    expect(out.error).toBe('base_mandate_unavailable')
  })

  it('no kernelAddress -> settled failure at stage "mandate", never throws', async () => {
    const out = await run({ kernelAddress: null })
    expect(out).toMatchObject({ success: false, stage: 'mandate' })
    expect(out.error).toBe('base_mandate_unavailable')
  })

  it('no stored mandate -> settled failure (mandate setup is its own ceremony, not run here)', async () => {
    const deps = okDeps()
    deps.readStoredMandate.mockReturnValue(null)
    const out = await run({ deps })
    expect(out).toMatchObject({ success: false, stage: 'mandate' })
    expect(out.error).toBe('base_mandate_unavailable')
    expect(deps.getMandateStatus).not.toHaveBeenCalled()
    expect(deps.runFarmFlow).not.toHaveBeenCalled()
  })

  it('a late remote revoke after the exact quote blocks pull, burn, and farm dispatch', async () => {
    const deps = okDeps()
    deps.getMandateStatus.mockResolvedValue({ ...activeEvidence(), status: 'revoked' })
    const out = await run({ deps })
    expect(out).toMatchObject({ success: false, stage: 'mandate' })
    expect(out.error).toBe('base_mandate_unavailable')
    expect(deps.estimateMinShares).toHaveBeenCalledTimes(1)
    expect(deps.runAgentPull).not.toHaveBeenCalled()
    expect(deps.runAgentBurn).not.toHaveBeenCalled()
    expect(deps.runFarmFlow).not.toHaveBeenCalled()
  })

  it('kernelAddress mismatch between the threaded param and the stored mandate fails closed BEFORE the burn (VF Wallet Task 6)', async () => {
    const deps = okDeps()
    const staleKernel = '0x0000000000000000000000000000000000000BB2'
    deps.readStoredMandate = vi.fn(() => ({ ...storedMandate(), kernelAddress: staleKernel }))
    const out = await run({ deps, kernelAddress: KERNEL })
    expect(out).toMatchObject({ success: false, stage: 'mandate' })
    expect(out.error).toBe('base_mandate_unavailable')
    expect(deps.getMandateStatus).not.toHaveBeenCalled()
    expect(deps.runFarmFlow).not.toHaveBeenCalled()
  })

  it('stellarOwner mismatch between connectedAddress and the stored mandate fails closed (no silent adoption on wallet switch)', async () => {
    const deps = okDeps()
    deps.readStoredMandate = vi.fn(() => ({ ...storedMandate(), stellarOwner: 'GDIFFERENTOWNER' }))
    const out = await run({ deps, connectedAddress: STELLAR_OWNER })
    expect(out).toMatchObject({ success: false, stage: 'mandate' })
    expect(out.error).toBe('base_mandate_unavailable')
    expect(deps.runFarmFlow).not.toHaveBeenCalled()
  })

  it('a getMandateStatus rejection (relayer blip) degrades to invalid, never throws', async () => {
    const deps = okDeps()
    deps.getMandateStatus.mockRejectedValue(new Error('relayer timeout'))
    const out = await run({ deps })
    expect(out).toMatchObject({ success: false, stage: 'mandate' })
  })

  it('minShares comes from the live quote, not a hardcoded 1n', async () => {
    const deps = okDeps()
    await run({ deps })
    expect(deps.estimateMinShares).toHaveBeenCalledWith({
      pool: baseVaults[0].address,
      amountBaseUnits: expect.any(BigInt),
      publicClient: expect.objectContaining({}),
    })
  })

  it('a rejecting quote settles { success:false, stage:"mandate" }, never throws, and never reaches the farm step', async () => {
    const deps = okDeps()
    deps.estimateMinShares.mockRejectedValue(new Error('rpc down'))
    const out = await run({ deps })
    expect(out).toMatchObject({ success: false, stage: 'mandate' })
    expect(deps.runFarmFlow).not.toHaveBeenCalled()
  })

  it('the injected burn dep pulls funds to the bridge agent THEN burns, both via the session key', async () => {
    const deps = okDeps()
    let burnDep
    deps.runFarmFlow = vi.fn(async ({ deps: farmDeps }) => {
      burnDep = farmDeps.burn
      const out = await burnDep({ amountUnits: 12_345_670n })
      return { burnHash: out.burnHash, jobId: 'job-x', finalStatus: 'done' }
    })
    const sessionKey = { rawPublicKey: new Uint8Array(32).fill(9), sign: vi.fn() }
    const out = await run({ deps, bridgeSessionKey: sessionKey })

    expect(deps.runAgentPull).toHaveBeenCalledTimes(1)
    expect(deps.runAgentPull).toHaveBeenCalledWith({
      agentAddress: BRIDGE_AGENT,
      amount: 12_345_670n,
      sessionKey,
    })
    expect(deps.runAgentBurn).toHaveBeenCalledTimes(1)
    expect(deps.runAgentBurn).toHaveBeenCalledWith(
      expect.objectContaining({
        bridgeAgentAddress: BRIDGE_AGENT,
        amountUnits: 12_345_670n,
        sessionKey,
      })
    )
    const pullOrder = deps.runAgentPull.mock.invocationCallOrder[0]
    const burnOrder = deps.runAgentBurn.mock.invocationCallOrder[0]
    expect(pullOrder).toBeLessThan(burnOrder)
    expect(out.burnHash).toBe('HBURNAGENT')
  })

  it('mint_recipient is derived from the THREADED kernelAddress param, never re-read from storage (IMPORTANT 2 fix)', async () => {
    const deps = okDeps()
    // VF Wallet Task 6 tightened this further: a threaded kernelAddress that DISAGREES with the
    // stored mandate now fails closed before reaching the burn at all (see the "kernelAddress
    // mismatch" test above) — so the only case that still reaches runAgentBurn is agreement.
    // What this test still locks: mint_recipient comes from the caller's PARAM, not by re-reading
    // storage a second time inside the burn dep.
    let burnArgs
    deps.runAgentBurn = vi.fn(async (args) => {
      burnArgs = args
      return { burnHash: 'H' }
    })
    deps.runFarmFlow = vi.fn(async ({ deps: farmDeps }) => {
      await farmDeps.burn({ amountUnits: 1_000_000n })
      return { burnHash: 'H', jobId: 'j', finalStatus: 'done' }
    })
    const out = await run({ deps, kernelAddress: KERNEL })
    expect(Buffer.from(burnArgs.mintRecipient).toString('hex').slice(-40)).toBe(
      '0000000000000000000000000000000000000aa1'
    )
    expect(out.baseAccount).toBe(KERNEL)
  })

  it('a failed relayed pull surfaces as a farm-stage failure, never silently burning zero, and carries NO stranded-funds flag (nothing moved yet)', async () => {
    const deps = okDeps()
    deps.runFarmFlow = vi.fn(async ({ deps: farmDeps }) =>
      farmDeps.burn({ amountUnits: 1_000_000n })
    )
    deps.runAgentPull.mockResolvedValue(null) // relay unavailable
    const out = await run({ deps })
    expect(out).toMatchObject({ success: false, stage: 'farm' })
    expect(out.error).toBe('base_farm_unavailable')
    expect(deps.runAgentBurn).not.toHaveBeenCalled()
    expect(out.pulled).toBeUndefined()
    expect(out.bridgeAgentAddress).toBeUndefined()
    expect(out.allocations).toEqual([
      expect.objectContaining({
        amount: { token: 'USDC', units: '100000000', decimals: 6 },
        custody: { location: 'owner', confirmed: true, checkedAt: null },
      }),
    ])
  })

  it('pull-ok/burn-fails (stranded funds): the failure payload carries pulled:true + bridgeAgentAddress as the recovery handle, in BOTH the event and the return value', async () => {
    const deps = okDeps()
    deps.runFarmFlow = vi.fn(async ({ deps: farmDeps }) =>
      farmDeps.burn({ amountUnits: 1_000_000n })
    )
    deps.runAgentBurn.mockRejectedValue(new Error('burn tx rejected'))
    const events = []
    const onEvent = (name, data) => events.push({ name, data })
    const out = await run({ deps, onEvent })

    expect(out).toMatchObject({
      success: false,
      stage: 'burn',
      error: 'base_burn_unavailable',
      pulled: true,
      bridgeAgentAddress: BRIDGE_AGENT,
      custody: { location: 'agent', confirmed: true, checkedAt: null },
    })
    expect(out.allocations[0].custody).toEqual({
      location: 'agent',
      confirmed: true,
      checkedAt: null,
    })
    const failedEvent = events.find((e) => e.name === 'baseleg-failed')
    expect(failedEvent.data).toMatchObject({
      stage: 'burn',
      pulled: true,
      bridgeAgentAddress: BRIDGE_AGENT,
    })
  })

  it('projects a possibly-dispatched CCTP burn as unknown custody with burn reconciliation evidence', async () => {
    const deps = okDeps()
    deps.runFarmFlow = vi.fn(async ({ deps: farmDeps }) =>
      farmDeps.burn({ amountUnits: 1_000_000n })
    )
    deps.runAgentBurn.mockRejectedValue(
      Object.assign(new Error('burn response lost after dispatch'), {
        code: 'VF_SUBMISSION_UNKNOWN',
        submission: 'unknown',
        stage: 'burn',
        result: { hash: 'HBURN-MAYBE', status: 'PENDING' },
      })
    )

    const out = await run({ deps })

    expect(out).toMatchObject({
      success: false,
      stage: 'burn',
      custody: { location: 'unknown', confirmed: false, checkedAt: null },
      recovery: {
        action: 'reconcile-cctp-burn',
        phase: 'cctp_burn',
        reasonCode: 'submission_unknown',
        evidence: {
          submission: 'unknown',
          stage: 'cctp_burn',
          reportedStage: 'burn',
          result: { hash: 'HBURN-MAYBE', status: 'PENDING' },
        },
      },
    })
    expect(out.allocations[0]).toMatchObject({
      custody: { location: 'unknown', confirmed: false, checkedAt: null },
      recovery: out.recovery,
    })
    expect(out.allocations[0].custody.location).not.toBe('agent')
  })

  it('projects an uncertain funding pull with pull-specific reconciliation evidence', async () => {
    const deps = okDeps()
    deps.runFarmFlow = vi.fn(async ({ deps: farmDeps }) =>
      farmDeps.burn({ amountUnits: 1_000_000n })
    )
    deps.runAgentPull.mockRejectedValue(
      Object.assign(new Error('pull response lost after dispatch'), {
        code: 'VF_SUBMISSION_UNKNOWN',
        submission: 'unknown',
        stage: 'pull',
        result: { hash: 'HPULL-MAYBE', status: 'PENDING' },
      })
    )

    const out = await run({ deps })

    expect(out).toMatchObject({
      success: false,
      custody: { location: 'unknown', confirmed: false, checkedAt: null },
      recovery: {
        action: 'reconcile-pull',
        phase: 'pull',
        reasonCode: 'submission_unknown',
        evidence: {
          submission: 'unknown',
          stage: 'pull',
          result: { hash: 'HPULL-MAYBE', status: 'PENDING' },
        },
      },
    })
    expect(out.allocations[0]).toMatchObject({ custody: out.custody, recovery: out.recovery })
  })

  it('uses generic reconciliation for an unrecognized uncertain Base phase', async () => {
    const deps = okDeps()
    deps.runFarmFlow.mockRejectedValue(
      Object.assign(new Error('unknown Base response lost'), {
        code: 'VF_SUBMISSION_UNKNOWN',
        submission: 'unknown',
        stage: 'unexpected-phase',
        result: { hash: 'HUNKNOWN', status: 'PENDING' },
      })
    )

    const out = await run({ deps })

    expect(out.recovery).toMatchObject({
      action: 'reconcile-unknown-base-submission',
      phase: 'unknown',
      evidence: {
        stage: 'unknown',
        reportedStage: 'farm',
        result: { hash: 'HUNKNOWN', status: 'PENDING' },
      },
    })
    expect(out.recovery.action).not.toBe('reconcile-cctp-burn')
    expect(out.custody).toEqual({ location: 'unknown', confirmed: false, checkedAt: null })
  })

  it('farm failure is settled, not thrown', async () => {
    const deps = okDeps()
    deps.runFarmFlow.mockRejectedValue(new Error('relayer down'))
    const out = await run({ deps })
    expect(out).toMatchObject({ success: false, stage: 'farm' })
  })

  it('non-Error rejection (bare string) settles, never rejects', async () => {
    const deps = okDeps()
    deps.runFarmFlow.mockRejectedValue('relayer declined')
    await expect(run({ deps })).resolves.toMatchObject({
      success: false,
      stage: 'farm',
      error: 'base_farm_unavailable',
    })
  })

  it('settles failed allocations even when the fallback amount cannot be derived from a zero total', async () => {
    const deps = okDeps()
    deps.readStoredMandate.mockReturnValue(null)
    const out = await run({
      deps,
      totalAmount: 0,
      baseVaults: [
        {
          address: '0x389250872044368759D3db5C09b2706A6628d4e0',
          allocationId: 'run-zero:bridge:pool-a',
          allocation: 1,
        },
      ],
    })
    expect(out).toMatchObject({ success: false, stage: 'mandate' })
    expect(out.allocations).toHaveLength(1)
    expect(out.allocations[0].amount).toEqual({ token: 'USDC', units: '0', decimals: 6 })
  })
})

describe('amount-free live mandate gate', () => {
  it('quotes every allocation then performs one amount-free live check immediately before farm', async () => {
    const trace = []
    const deps = okDeps()
    const firstQuote = deferred()
    const secondQuote = deferred()
    const quoteByPool = new Map()
    deps.estimateMinShares.mockImplementation(async ({ pool }) => {
      trace.push(`quote-start:${pool}`)
      const control = quoteByPool.get(pool)
      const value = await control.promise
      trace.push(`quote-done:${pool}`)
      return value
    })
    deps.getMandateStatus.mockImplementation(async (mandateId, identity) => {
      trace.push('status')
      expect(mandateId).toBe(MANDATE_ID)
      expect(identity).toEqual({ stellarOwner: STELLAR_OWNER, kernelAddress: KERNEL })
      return activeEvidence()
    })
    deps.runFarmFlow.mockImplementation(async (params) => {
      trace.push('farm')
      expect(params.mandateId).toBe(MANDATE_ID)
      expect(params).not.toHaveProperty('serializedApproval')
      return {
        burnHash: 'BURN',
        jobId: 'job-order',
        finalStatus: 'done',
        associationDelivery: { complete: true, blocked: false },
        evidenceDelivery: { complete: true, blocked: false },
        allocations: params.allocations.map((allocation) => ({
          allocationId: allocation.allocationId,
          bindingId: params.bindingId,
          executionId: `${params.runId}:exec:${allocation.allocationId}`,
          childId: 'job-order',
          userOpHash: `0x${'11'.repeat(32)}`,
          mintTxHash: `0x${'22'.repeat(32)}`,
          depositTxHash: `0x${'33'.repeat(32)}`,
          recoveryVersion: 1,
          success: true,
          finalStatus: 'done',
          custody: { location: 'base', confirmed: true, checkedAt: 1 },
        })),
      }
    })
    const vaults = [
      {
        address: '0x389250872044368759D3db5C09b2706A6628d4e0',
        allocation: 0.5,
        allocationId: 'run-order:bridge:aave-v3',
      },
      {
        address: '0xadD3c1A75c7Cef2516b51750959BD829a4AD4761',
        allocation: 0.5,
        allocationId: 'run-order:bridge:moonwell',
      },
    ]
    quoteByPool.set(vaults[0].address, firstQuote)
    quoteByPool.set(vaults[1].address, secondQuote)

    const execution = run({ deps, baseVaults: vaults, runId: 'run-order' })
    await vi.waitFor(() => expect(deps.estimateMinShares).toHaveBeenCalled())
    expect(deps.getMandateStatus).not.toHaveBeenCalled()
    expect(deps.runFarmFlow).not.toHaveBeenCalled()

    firstQuote.resolve(98n)
    await vi.waitFor(() =>
      expect(deps.estimateMinShares).toHaveBeenCalledWith(
        expect.objectContaining({ pool: vaults[1].address })
      )
    )
    expect(deps.getMandateStatus).not.toHaveBeenCalled()
    expect(deps.runFarmFlow).not.toHaveBeenCalled()

    secondQuote.resolve(98n)
    const result = await execution

    expect(result.success).toBe(true)
    expect(trace.filter((entry) => entry === 'status')).toHaveLength(1)
    expect(trace.filter((entry) => entry === 'farm')).toHaveLength(1)
    const statusIndex = trace.indexOf('status')
    const farmIndex = trace.indexOf('farm')
    const quoteDoneIndexes = vaults.map((vault) => trace.indexOf(`quote-done:${vault.address}`))
    expect(quoteDoneIndexes.every((index) => index >= 0 && index < statusIndex)).toBe(true)
    expect(statusIndex).toBe(Math.max(...quoteDoneIndexes) + 1)
    expect(farmIndex).toBe(statusIndex + 1)
    expect(JSON.stringify(result)).not.toMatch(
      /serializedApproval|capability|sessionPrivateKey|Authorization|Bearer|Cookie/i
    )
  })

  it.each([
    [
      'pending activation',
      {
        version: 3,
        status: 'pending_activation',
        reasonCodes: [],
        expected: {},
        observed: {},
        checks: {},
      },
    ],
    [
      'activation uncertain',
      {
        version: 3,
        status: 'activation_uncertain',
        reasonCodes: [],
        expected: {},
        observed: {},
        checks: {},
      },
    ],
    ['revoked', activeEvidence({ status: 'revoked' })],
    ['expired', activeEvidence({ status: 'expired' })],
    ['mismatch', activeEvidence({ status: 'mismatch' })],
    ['unknown', activeEvidence({ status: 'unknown' })],
    ['malformed active', activeEvidence({ observed: {}, checks: {} })],
  ])(
    'fails closed at mandate stage for %s before pull, burn, or farm',
    async (_label, evidence) => {
      const deps = okDeps()
      deps.getMandateStatus.mockResolvedValue(evidence)

      const result = await run({ deps })

      expect(result).toMatchObject({ success: false, stage: 'mandate' })
      expect(deps.getMandateStatus).toHaveBeenCalledTimes(1)
      expect(deps.runAgentPull).not.toHaveBeenCalled()
      expect(deps.runAgentBurn).not.toHaveBeenCalled()
      expect(deps.runFarmFlow).not.toHaveBeenCalled()
    }
  )

  it('settles a status transport rejection as a mandate failure before money moves', async () => {
    const deps = okDeps()
    deps.getMandateStatus.mockRejectedValue(new Error('secret transport detail'))

    await expect(run({ deps })).resolves.toMatchObject({ success: false, stage: 'mandate' })
    expect(deps.getMandateStatus).toHaveBeenCalledTimes(1)
    expect(deps.runAgentPull).not.toHaveBeenCalled()
    expect(deps.runAgentBurn).not.toHaveBeenCalled()
    expect(deps.runFarmFlow).not.toHaveBeenCalled()
  })
})
