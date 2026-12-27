// frontend/src/wallet/send.test.js
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Keypair, Account } from '@stellar/stellar-sdk'
import { isKnownVault, buildPaymentXdr, previewSend, sendPayment } from '../send.js'
import { decodeForConfirm } from '../clearSign.js'
import { VAULT_CATALOG } from '../../config.js'
import { SOROBAN_ACTIVE_VAULT_ADDRESS, STELLAR_NETWORK } from '../../stellar/config.js'
import { eligibility } from '../../vfapi/client.js'
import { getVfApiKey } from '../vfKey.js'
import { makeVfClient } from '../../vfapi/httpClient.js'
import { withSecret } from '../classicAccount.js'

// The catalog's one real venue points at the single deployed Soroban vault (a C-address), which
// is not a valid classic-payment destination (Operation.payment only accepts G/M ed25519 account
// IDs). Two destination-address SHAPES stand in for that SAME venue below, not two venues: a
// classic stand-in (a valid G-address, so "send a payment to a known vault" scenarios can build a
// real, signable classic transaction — name/protocol stay real) and the venue's own real, un-mocked
// C-address (kept so the "gate step 5" regression further down can prove previewSend's known-vault
// branch also fires for a genuine Soroban address, looked up by that real address, not by position).
// NOTE: the replacement address is a literal (not an outer const) because vi.mock factories are
// hoisted above the rest of the module — referencing an outer binding here throws a ReferenceError.
vi.mock('../../config.js', async (importOriginal) => {
  const actual = await importOriginal()
  const [liveVenue] = actual.VAULT_CATALOG
  return {
    ...actual,
    VAULT_CATALOG: [
      { ...liveVenue, address: 'GDRXE2BQUC3AZNPVFSCEZ76NJ3WWL25FYFK6RGZGIEKWE4SOOHSUJUJ6' },
      liveVenue,
    ],
  }
})

const poolReadHarness = vi.hoisted(() => ({ read: null }))

vi.mock('../../strategy/testnetPoolGate.js', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    readTestnetPoolState: (...args) => poolReadHarness.read(...args),
  }
})

vi.mock('../../vfapi/client.js', () => ({ eligibility: vi.fn() }))

// Default: no stored key → the local-gate path. Gateway tests flip these per-test.
vi.mock('../vfKey.js', () => ({ getVfApiKey: vi.fn(() => '') }))
vi.mock('../../vfapi/httpClient.js', () => ({ makeVfClient: vi.fn() }))

vi.mock('../classicAccount.js', async () => {
  const { Keypair: RealKeypair } = await import('@stellar/stellar-sdk')
  return {
    horizonServer: vi.fn(() => ({})),
    withSecret: vi.fn(async (fn) => fn(RealKeypair.random())),
  }
})

const FROM = Keypair.random().publicKey()

const ADMIN = 'GATALTGTWIOT6BUDBCZM3Q4OQ4BO2COLOAZ7IYSKPLC2PMSOPPGF5V56'
const OK_POOL_READ = {
  ok: true,
  readAt: 1_900_000_000_000,
  state: {
    vaultPaused: false,
    lifeboatDerisked: false,
    poolStatus: 0,
    usdcEnabled: true,
    utilizationBps: 5000,
    poolCash: 100_0000000n,
    strategyBalance: 90_0000000n,
    poolAdmin: ADMIN,
    adminKeyType: 'single_key',
  },
}

function stubHorizon(sourceAddr = FROM) {
  return {
    loadAccount: vi.fn(async () => new Account(sourceAddr, '1')),
    submitTransaction: vi.fn(async () => ({ hash: 'deadbeef' })),
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  poolReadHarness.read = vi.fn(async () => OK_POOL_READ)
})

describe('send - vault detection', () => {
  it('flags a known vault address and ignores a random one', () => {
    const vaultAddr = VAULT_CATALOG[0].address
    expect(isKnownVault(vaultAddr).hit).toBe(true)
    expect(isKnownVault(vaultAddr).vault.name).toBe(VAULT_CATALOG[0].name)
    expect(isKnownVault('GRANDOMADDRESSNOTAVAULT').hit).toBe(false)
  })
})

describe('buildPaymentXdr', () => {
  it('builds a native XLM payment that decodes to the expected fields, no memo', async () => {
    const to = Keypair.random().publicKey()
    const horizon = stubHorizon()

    const { xdr } = await buildPaymentXdr({
      from: FROM,
      to,
      asset: 'XLM',
      amount: '5.0000000',
      horizon,
    })

    const decoded = decodeForConfirm(xdr)
    expect(decoded.ops[0]).toMatchObject({
      type: 'payment',
      asset: 'XLM',
      amount: '5.0000000',
      destination: to,
    })
    expect(decoded.memo).toBe('')
  })

  it('attaches a memo when one is provided', async () => {
    const to = Keypair.random().publicKey()
    const horizon = stubHorizon()

    const { xdr } = await buildPaymentXdr({
      from: FROM,
      to,
      asset: 'XLM',
      amount: '1.0000000',
      memo: 'hello',
      horizon,
    })

    expect(decodeForConfirm(xdr).memo).toBe('hello')
  })

  it('builds an issued-asset payment, decoded asset as CODE:ISSUER', async () => {
    const to = Keypair.random().publicKey()
    const issuer = Keypair.random().publicKey()
    const horizon = stubHorizon()

    const { xdr } = await buildPaymentXdr({
      from: FROM,
      to,
      asset: { code: 'USDC', issuer },
      amount: '10.0000000',
      horizon,
    })

    const decoded = decodeForConfirm(xdr)
    expect(decoded.ops[0].asset).toBe(`USDC:${issuer}`)
    expect(decoded.ops[0].amount).toBe('10.0000000')
  })
})

describe('previewSend', () => {
  it('reports the vault verdict for a known-vault destination without building a payment', async () => {
    eligibility.mockResolvedValueOnce({ allow: false, reasons: ['x'] })
    const horizon = stubHorizon()

    const result = await previewSend({
      from: FROM,
      to: VAULT_CATALOG[0].address,
      asset: 'XLM',
      amount: '1.0000000',
      horizon,
    })

    expect(result.confirm).toBeDefined()
    expect(result.confirm.kind).toBe('vault')
    expect(result.confirm.decodable).toBe(false)
    expect(result.confirm.ops[0]).toEqual({
      destination: VAULT_CATALOG[0].address,
      asset: 'XLM',
      amount: '1.0000000',
    })
    expect(horizon.loadAccount).not.toHaveBeenCalled()
    expect(result.vault).toEqual({
      hit: true,
      name: VAULT_CATALOG[0].name,
      allow: false,
      reasons: ['x'],
      source: 'local',
    })
    expect(poolReadHarness.read).toHaveBeenCalledTimes(1)
    expect(poolReadHarness.read.mock.calls[0][0]).toMatchObject({ nowMs: expect.any(Number) })
    expect(eligibility).toHaveBeenCalledWith({
      vault: VAULT_CATALOG[0].protocol,
      amount: '1.0000000',
      network: STELLAR_NETWORK,
      testnetPoolRead: OK_POOL_READ,
    })
  })

  it('reads the testnet pool fresh and forwards testnetPoolRead to the local gate', async () => {
    const read = { ...OK_POOL_READ, readAt: 12345 }
    poolReadHarness.read.mockResolvedValueOnce(read)
    eligibility.mockResolvedValueOnce({ allow: true, reasons: [] })
    const horizon = stubHorizon()

    const result = await previewSend({
      from: FROM,
      to: VAULT_CATALOG[0].address,
      asset: 'XLM',
      amount: '1.0000000',
      horizon,
    })

    expect(poolReadHarness.read).toHaveBeenCalledTimes(1)
    expect(eligibility).toHaveBeenCalledWith({
      vault: VAULT_CATALOG[0].protocol,
      amount: '1.0000000',
      network: STELLAR_NETWORK,
      testnetPoolRead: read,
    })
    expect(result.vault.allow).toBe(true)
  })

  it('forwards a missing read result so the gate fails closed with READ_FAILED', async () => {
    const missing = { ok: false, missing: ['pool.get_config'], readAt: 12345 }
    poolReadHarness.read.mockResolvedValueOnce(missing)
    eligibility.mockResolvedValueOnce({
      allow: false,
      reasons: ['Pool condition cannot be checked right now. Please try again shortly.'],
    })
    const horizon = stubHorizon()

    const result = await previewSend({
      from: FROM,
      to: VAULT_CATALOG[0].address,
      asset: 'XLM',
      amount: '1.0000000',
      horizon,
    })

    expect(eligibility).toHaveBeenCalledWith(
      expect.objectContaining({ network: STELLAR_NETWORK, testnetPoolRead: missing })
    )
    expect(result.vault.allow).toBe(false)
    expect(result.vault.reasons).toContain(
      'Pool condition cannot be checked right now. Please try again shortly.'
    )
  })

  it('converts a thrown testnet read into a missing read result for the gate', async () => {
    poolReadHarness.read.mockRejectedValueOnce(new Error('rpc down'))
    eligibility.mockResolvedValueOnce({
      allow: false,
      reasons: ['Pool condition cannot be checked right now. Please try again shortly.'],
    })
    const horizon = stubHorizon()

    await previewSend({
      from: FROM,
      to: VAULT_CATALOG[0].address,
      asset: 'XLM',
      amount: '1.0000000',
      horizon,
    })

    const forwarded = eligibility.mock.calls[0][0]
    expect(forwarded).toMatchObject({ network: STELLAR_NETWORK })
    expect(forwarded.testnetPoolRead).toMatchObject({
      ok: false,
      missing: ['readTestnetPoolState'],
      readAt: expect.any(Number),
    })
  })

  it('does not throw for the REAL catalog C-address vault (gate step 5 regression)', async () => {
    eligibility.mockResolvedValueOnce({ allow: true, reasons: [] })
    const horizon = stubHorizon()
    // The catalog's single live venue, found by its real (un-mocked) Soroban C-address rather
    // than by array position — Operation.payment would throw "destination is invalid" on it if
    // previewSend built the XDR for this address.
    const cVault = VAULT_CATALOG.find((v) => v.address === SOROBAN_ACTIVE_VAULT_ADDRESS)

    const result = await previewSend({
      from: FROM,
      to: cVault.address,
      asset: 'XLM',
      amount: '5',
      horizon,
    })

    expect(result.vault.hit).toBe(true)
    expect(result.vault.name).toBe(cVault.name)
    expect(result.confirm.ops[0].destination).toBe(cVault.address)
    expect(horizon.loadAccount).not.toHaveBeenCalled()
  })

  it('does not gate a non-vault destination', async () => {
    const horizon = stubHorizon()
    const to = Keypair.random().publicKey()

    const result = await previewSend({
      from: FROM,
      to,
      asset: 'XLM',
      amount: '1.0000000',
      horizon,
    })

    expect(result.vault).toEqual({ hit: false })
    expect(eligibility).not.toHaveBeenCalled()
  })
})

describe('sendPayment', () => {
  it('signs and submits an ungated, non-vault payment', async () => {
    const horizon = stubHorizon()
    const to = Keypair.random().publicKey()

    const result = await sendPayment({
      from: FROM,
      to,
      asset: 'XLM',
      amount: '2.0000000',
      horizon,
    })

    expect(result).toEqual({ hash: 'deadbeef', status: 'SUCCESS' })
    expect(horizon.submitTransaction).toHaveBeenCalledTimes(1)
    expect(eligibility).not.toHaveBeenCalled()
  })

  it('binds local signing to the sender public key', async () => {
    const horizon = stubHorizon()
    const to = Keypair.random().publicKey()

    await sendPayment({
      from: FROM,
      to,
      asset: 'XLM',
      amount: '1.0000000',
      horizon,
    })

    expect(withSecret).toHaveBeenCalledWith(expect.any(Function), { expectedPublicKey: FROM })
  })

  it('fails closed on an ineligible vault destination - never builds or submits', async () => {
    eligibility.mockResolvedValueOnce({ allow: false, reasons: ['blocked'] })
    const horizon = stubHorizon()

    await expect(
      sendPayment({
        from: FROM,
        to: VAULT_CATALOG[0].address,
        asset: 'XLM',
        amount: '1.0000000',
        horizon,
      })
    ).rejects.toThrow(/ineligible/)

    expect(horizon.loadAccount).not.toHaveBeenCalled()
    expect(horizon.submitTransaction).not.toHaveBeenCalled()
  })

  it('proceeds to sign and submit when the vault gate allows', async () => {
    eligibility.mockResolvedValueOnce({ allow: true, reasons: [] })
    const horizon = stubHorizon()

    const result = await sendPayment({
      from: FROM,
      to: VAULT_CATALOG[0].address,
      asset: 'XLM',
      amount: '1.0000000',
      horizon,
    })

    expect(result).toEqual({ hash: 'deadbeef', status: 'SUCCESS' })
    expect(horizon.submitTransaction).toHaveBeenCalledTimes(1)
  })
})

describe('vault verdict via VF gateway (stored API key)', () => {
  it('routes F8 through the gateway with the stored vf_ key and blocks on a reject', async () => {
    getVfApiKey.mockReturnValueOnce('vf_test')
    const remote = vi.fn(async () => ({ allow: false, reasons: ['unaudited'] }))
    makeVfClient.mockReturnValueOnce({ eligibility: remote })
    const horizon = stubHorizon()

    await expect(
      sendPayment({
        from: FROM,
        to: VAULT_CATALOG[0].address,
        asset: 'XLM',
        amount: '1.0000000',
        horizon,
      })
    ).rejects.toThrow(/ineligible: unaudited/)

    expect(makeVfClient).toHaveBeenCalledWith({ apiKey: 'vf_test' })
    // Address + protocol slug + integer base units (7 dp) — the server contract.
    expect(remote).toHaveBeenCalledWith({
      vault: VAULT_CATALOG[0].address,
      protocol: VAULT_CATALOG[0].protocol,
      amount: '10000000',
    })
    expect(eligibility).not.toHaveBeenCalled() // local gate skipped when a key is stored
    expect(poolReadHarness.read).not.toHaveBeenCalled()
    expect(horizon.submitTransaction).not.toHaveBeenCalled()
  })

  it('fails closed when the gateway errors (bad key / network)', async () => {
    getVfApiKey.mockReturnValueOnce('vf_bad')
    makeVfClient.mockReturnValueOnce({
      eligibility: vi.fn(async () => {
        throw new Error('Invalid API key')
      }),
    })

    const result = await previewSend({
      from: FROM,
      to: VAULT_CATALOG[0].address,
      asset: 'XLM',
      amount: '1.0000000',
      horizon: stubHorizon(),
    })

    expect(result.vault.allow).toBe(false)
    expect(result.vault.source).toBe('api')
    expect(result.vault.reasons[0]).toMatch(/Invalid API key/)
  })
})
