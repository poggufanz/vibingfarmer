import { describe, it, expect, vi, beforeEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { computeBasket } from '../basketFilter.js'
import { eligibility as clientEligibility } from '../../vfapi/client.js'
import { evaluate } from '../eligibilityGate.js'
import { resolve } from '../vaultFacts.js'
import { CAPTURED_AT } from '../vaultFactsSnapshot.js'
import eligibilityHandler from '../../../api/vf/eligibility.js'
import scanHandler from '../../../api/vf/scan.js'
import { storeFrom } from '../../../api/vf/_db.js'
import { issueKey } from '../../../api/vf/_keystore.js'

const NOW = 1_900_000_000_000
const FRESH_FACTS_NOW = CAPTURED_AT + 1000
const ADMIN = 'GATALTGTWIOT6BUDBCZM3Q4OQ4BO2COLOAZ7IYSKPLC2PMSOPPGF5V56'

const okRead = (over = {}) => ({
  ok: true,
  readAt: NOW,
  state: {
    vaultPaused: false,
    lifeboatDerisked: false,
    poolStatus: 0,
    usdcEnabled: true,
    utilizationBps: 5000,
    poolCash: 10_0000000n,
    strategyBalance: 9_0000000n,
    poolAdmin: ADMIN,
    adminKeyType: 'single_key',
    ...over,
  },
})

const failedRead = () => ({
  ok: false,
  missing: ['pool.get_config'],
  readAt: NOW,
})

const stellarAgent = (protocol = 'blend-usdc') => ({
  id: 'w-stellar',
  allocation: 100,
  vault: { protocol, chain: 'stellar', addr: 'CVAULT' },
})

const baseAgent = () => ({
  id: 'w-base',
  allocation: 100,
  vault: {
    protocol: 'vf-erc4626-proxy',
    factSlug: 'aave-v3-base',
    chain: 'base',
    addr: '0x389250872044368759D3db5C09b2706A6628d4e0',
  },
})

function mockRes() {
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

let apiKey
beforeEach(async () => {
  ;({ key: apiKey } = await issueKey(storeFrom({}), {
    owner: 'GTESTNET',
    scopes: ['market', 'scan'],
    rateLimit: 1000,
    env: 'test',
    expiresAt: null,
  }))
})

describe('testnet pool routing in basketFilter', () => {
  it('testnet network uses the shared testnet pool gate (OK allows)', () => {
    const read = okRead()
    const result = computeBasket([stellarAgent()], NOW, {
      network: 'testnet',
      testnetPoolRead: read,
    })
    expect(result.allFailed).toBe(false)
    expect(result.survivors).toHaveLength(1)
    expect(result.verdictBySlug['blend-usdc']).toMatchObject({
      eligible: true,
      code: 'OK',
      message: '',
      readAt: NOW,
    })
  })

  it('testnet network drops a full pool with the exact POOL_FULL message', () => {
    const read = okRead({ utilizationBps: 8500 })
    const result = computeBasket([stellarAgent()], NOW, {
      network: 'testnet',
      testnetPoolRead: read,
    })
    expect(result.allFailed).toBe(true)
    const verdict = result.verdictBySlug['blend-usdc']
    expect(verdict).toMatchObject({
      eligible: false,
      code: 'POOL_FULL',
      message:
        'The pool is too full and withdrawals may be delayed. Deposits reopen when utilization falls below 85%.',
      reasons: [
        'The pool is too full and withdrawals may be delayed. Deposits reopen when utilization falls below 85%.',
      ],
      readAt: NOW,
    })
  })

  it('testnet network drops READ_FAILED results', () => {
    const result = computeBasket([stellarAgent()], NOW, {
      network: 'testnet',
      testnetPoolRead: failedRead(),
    })
    expect(result.allFailed).toBe(true)
    expect(result.verdictBySlug['blend-usdc']).toMatchObject({
      eligible: false,
      code: 'READ_FAILED',
      message: 'Pool condition cannot be checked right now. Please try again shortly.',
      reasons: ['Pool condition cannot be checked right now. Please try again shortly.'],
    })
  })

  it('testnet network rejects an unsupported venue with the actual reason', () => {
    const result = computeBasket([stellarAgent('not-a-venue')], NOW, {
      network: 'testnet',
      testnetPoolRead: okRead(),
    })
    expect(result.allFailed).toBe(true)
    expect(result.dropped[0].verdict.reasons.join(' ')).toMatch(
      /no eligibility facts for protocol: not-a-venue/
    )
  })

  it('mainnet and unknown networks keep using the old eligibilityGate.js rules', () => {
    const oldAave = evaluate(resolve('aave-v3'), FRESH_FACTS_NOW)
    expect(oldAave.eligible).toBe(true)
    for (const network of ['mainnet', 'unknown-network', undefined]) {
      const result = computeBasket(
        [{ id: 'w1', allocation: 50, vault: { protocol: 'aave-v3', chain: 'stellar' } }],
        FRESH_FACTS_NOW,
        { network, testnetPoolRead: okRead({ utilizationBps: 9999 }) }
      )
      expect(result.survivors).toHaveLength(1)
      expect(result.verdictBySlug['aave-v3'].eligible).toBe(true)
      expect(result.verdictBySlug['aave-v3'].code).toBeUndefined()
    }
  })

  it('Base pools stay rejected on testnet, mainnet, and unknown networks', () => {
    for (const network of ['testnet', 'mainnet', 'unknown-network']) {
      const result = computeBasket([baseAgent()], FRESH_FACTS_NOW, {
        network,
        testnetPoolRead: okRead(),
      })
      expect(result.allFailed).toBe(true)
      expect(result.survivors).toHaveLength(0)
      expect(result.dropped[0].verdict.eligible).toBe(false)
    }
  })
})

describe('API eligibility/scan parity with app rules', () => {
  it('testnet eligibility endpoint returns the same verdict as computeBasket for the same read', async () => {
    const read = okRead({ utilizationBps: 8500 })
    const readTestnetPoolStateImpl = vi.fn(async () => read)
    const res = mockRes()
    await eligibilityHandler(reqWithKey(), res, {
      network: 'testnet',
      nowMs: NOW,
      readTestnetPoolState: readTestnetPoolStateImpl,
    })
    expect(res.statusCode).toBe(200)
    const out = JSON.parse(res.body)
    expect(readTestnetPoolStateImpl).toHaveBeenCalledTimes(1)
    expect(readTestnetPoolStateImpl.mock.calls[0][0]).toMatchObject({ nowMs: NOW })
    const app = computeBasket([stellarAgent()], NOW, {
      network: 'testnet',
      testnetPoolRead: read,
    })
    const appVerdict = app.verdictBySlug['blend-usdc']
    expect(out.allow).toBe(appVerdict.eligible)
    expect(out.verdict).toMatchObject({
      protocol: 'blend-usdc',
      eligible: appVerdict.eligible,
      code: appVerdict.code,
      message: appVerdict.message,
      readAt: appVerdict.readAt,
      reasons: appVerdict.reasons,
    })
    expect(out.reasons).toEqual(appVerdict.reasons)
  })

  it('testnet scan endpoint returns the same verdict as the app for the same read', async () => {
    const previousVault = process.env.SOROBAN_VAULT_ADDRESS
    const vaultAddress = 'CDWHNHIHOGBPXAK23NCU37BCXRRHCNNCEG6IPE4Q7FXBYLTJ7UYYKM77'
    process.env.SOROBAN_VAULT_ADDRESS = vaultAddress
    try {
      const read = okRead()
      const res = mockRes()
      await scanHandler(
        {
          method: 'POST',
          url: '/api/vf/scan',
          body: { target: vaultAddress, protocol: 'blend-usdc' },
          headers: { authorization: `Bearer ${apiKey}`, 'x-real-ip': '8.8.8.8' },
        },
        res,
        {
          network: 'testnet',
          nowMs: NOW,
          readTestnetPoolState: vi.fn(async () => read),
        }
      )
      expect(res.statusCode).toBe(200)
      const out = JSON.parse(res.body)
      const app = computeBasket([stellarAgent()], NOW, {
        network: 'testnet',
        testnetPoolRead: read,
      })
      const appVerdict = app.verdictBySlug['blend-usdc']
      expect(out.eligibility).toMatchObject({
        protocol: 'blend-usdc',
        eligible: appVerdict.eligible,
        code: appVerdict.code,
        message: appVerdict.message,
        readAt: appVerdict.readAt,
        reasons: appVerdict.reasons,
      })
    } finally {
      if (previousVault === undefined) delete process.env.SOROBAN_VAULT_ADDRESS
      else process.env.SOROBAN_VAULT_ADDRESS = previousVault
    }
  })

  it('vfapi client local eligibility uses the same testnet gate result when network/testnetPoolRead are supplied', async () => {
    const read = okRead({ utilizationBps: 8500 })
    const out = await clientEligibility({
      vault: 'blend-usdc',
      amount: 100n,
      network: 'testnet',
      testnetPoolRead: read,
      nowMs: NOW,
    })
    const app = computeBasket([stellarAgent()], NOW, {
      network: 'testnet',
      testnetPoolRead: read,
    })
    const appVerdict = app.verdictBySlug['blend-usdc']
    expect(out.allow).toBe(appVerdict.eligible)
    expect(out.verdict).toMatchObject({
      protocol: 'blend-usdc',
      eligible: appVerdict.eligible,
      code: appVerdict.code,
      message: appVerdict.message,
      readAt: appVerdict.readAt,
      reasons: appVerdict.reasons,
    })
  })

  it('mainnet API eligibility uses the old gate and never calls the testnet reader', async () => {
    const readTestnetPoolStateImpl = vi.fn(async () => okRead())
    const res = mockRes()
    await eligibilityHandler(
      {
        method: 'POST',
        url: '/api/vf/eligibility',
        body: { vault: 'CVAULT', amount: '10000000', protocol: 'aave-v3' },
        headers: { authorization: `Bearer ${apiKey}`, 'x-real-ip': '8.8.8.8' },
      },
      res,
      { network: 'mainnet', nowMs: FRESH_FACTS_NOW, readTestnetPoolState: readTestnetPoolStateImpl }
    )
    expect(res.statusCode).toBe(200)
    const out = JSON.parse(res.body)
    expect(out.allow).toBe(true)
    expect(out.verdict.eligible).toBe(true)
    expect(out.verdict.code).toBeUndefined()
    expect(readTestnetPoolStateImpl).not.toHaveBeenCalled()
  })

  it('API eligibility rejects Base pools even on mainnet with fresh base facts', async () => {
    const res = mockRes()
    await eligibilityHandler(
      {
        method: 'POST',
        url: '/api/vf/eligibility',
        body: {
          vault: '0x389250872044368759D3db5C09b2706A6628d4e0',
          amount: '10000000',
          protocol: 'aave-v3-base',
        },
        headers: { authorization: `Bearer ${apiKey}`, 'x-real-ip': '8.8.8.8' },
      },
      res,
      { network: 'mainnet', nowMs: FRESH_FACTS_NOW }
    )
    expect(res.statusCode).toBe(200)
    const out = JSON.parse(res.body)
    expect(out.allow).toBe(false)
    expect(out.verdict.eligible).toBe(false)
    expect(out.reasons[0]).toMatch(/Base pools are not enabled/i)
  })
})

describe('UI text honesty for the testnet pool', () => {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const files = [
    '../../app.jsx',
    '../../screens.jsx',
    '../poolSafety.js',
    '../../components/strategy/PoolSafetyPanel.jsx',
  ]

  it('never contains the old snapshot-audit/TVL wording or mainnet TVL as a testnet metric', () => {
    for (const relative of files) {
      const source = fs.readFileSync(path.resolve(here, relative), 'utf8')
      expect(source).not.toMatch(/Audited,\s*TVL from snapshot/i)
      expect(source).not.toMatch(/TVL from snapshot/i)
      expect(source).not.toMatch(/mainnet TVL/i)
      expect(source).not.toMatch(/DeFiLlama, as of/i)
    }
  })

  it('keeps internal network wording out of app.jsx and user-facing copy in the live pool safety panel', () => {
    const source = fs.readFileSync(path.resolve(here, '../../app.jsx'), 'utf8')
    expect(source).not.toMatch(/Old network eligibility rules applied\./)
    expect(source).not.toMatch(/Not a testnet pool deposit\./)
    const panel = fs.readFileSync(
      path.resolve(here, '../../components/strategy/PoolSafetyPanel.jsx'),
      'utf8'
    )
    expect(panel).toMatch(/not this testnet pool/i)
    expect(panel).toMatch(/reference only/i)
  })

  it('keeps mainnet reputation explicitly separated in the pool safety data layer', () => {
    const source = fs.readFileSync(path.resolve(here, '../poolSafety.js'), 'utf8')
    expect(source).toMatch(/not this testnet pool/i)
    expect(source).toMatch(/reference only/i)
  })
})

function reqWithKey() {
  return {
    method: 'POST',
    url: '/api/vf/eligibility',
    body: { vault: 'CVAULT', amount: '10000000', protocol: 'blend-usdc' },
    headers: { authorization: `Bearer ${apiKey}`, 'x-real-ip': '8.8.8.8' },
  }
}
