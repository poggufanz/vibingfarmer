import { describe, it, expect, vi } from 'vitest'
import { describePnlLedger, readOwnerPnl, syncOwnerPnlTx } from '../pnlClient.js'
import { readOwnerMoney, aggregateOwnerPositions } from '../readOwnerMoney.js'
import { fetchUnifiedActivity, normalizePnlEventRows } from '../../history/unifiedHistory.js'

const OWNER = 'GCIOUP4UJAAFDBJNP5DY5CFJHBLEKGLHZ5E2AYRIIQ5VOZFVSTPRYHNS'
const AGENT_1 = 'CAGENT11111111111111111111111111111111111111111111111111'
const VAULT = 'CDWHNHIHOGBPXAK23NCU37BCXRRHCNNCEG6IPE4Q7FXBYLTJ7UYYKM77'
const NETWORK = 'stellar-testnet'
const TX_1 = 'a'.repeat(64)

describe('pnlClient.readOwnerPnl', () => {
  it('parses a complete PnL ledger response with exact BigInt strings', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      async json() {
        return {
          version: 1,
          owner: OWNER,
          network: NETWORK,
          principalRemainingUnits: '1000000000',
          totalDepositedUnits: '1500000000',
          totalWithdrawnUnits: '550000000',
          realizedPnlUnits: '50000000',
          principalUnavailable: false,
          byAgent: [
            {
              agentAddress: AGENT_1,
              vaultAddress: VAULT,
              status: 'active',
              sharesRemainingUnits: '1000000000',
              principalRemainingUnits: '1000000000',
              totalDepositedUnits: '1500000000',
              totalWithdrawnUnits: '550000000',
              realizedPnlUnits: '50000000',
              principalUnavailable: false,
            },
          ],
          events: [
            {
              txHash: TX_1,
              eventIndex: 0,
              eventType: 'deposit',
              agentAddress: AGENT_1,
              vaultAddress: VAULT,
              assetsUnits: '1500000000',
              sharesUnits: '1500000000',
              ppsUnits: '10000000',
              ledgerSeq: 4000,
              closedAt: '2026-07-22T12:00:00.000Z',
              source: 'chain-indexed',
            },
          ],
          coverage: {
            status: 'complete',
            indexedThroughLedger: 4050,
          },
        }
      },
    }))

    const res = await readOwnerPnl({ owner: OWNER, network: NETWORK, fetchImpl })
    expect(fetchImpl).toHaveBeenCalledWith(
      `/api/agent-index/pnl?owner=${encodeURIComponent(OWNER)}&network=${encodeURIComponent(NETWORK)}`,
      { signal: undefined }
    )
    expect(res).toMatchObject({
      state: 'complete',
      owner: OWNER,
      network: NETWORK,
      principalRemainingUnits: '1000000000',
      realizedPnlUnits: '50000000',
      principalUnavailable: false,
      coverage: { status: 'complete', indexedThroughLedger: 4050 },
    })
  })

  it('degrades honestly to unavailable on 5xx, network failure, or malformed JSON (never fabricates 0)', async () => {
    const err500 = await readOwnerPnl({
      owner: OWNER,
      network: NETWORK,
      fetchImpl: async () => ({
        ok: false,
        status: 503,
        async json() {
          return {}
        },
      }),
    })
    expect(err500).toMatchObject({
      state: 'unavailable',
      principalRemainingUnits: null,
      realizedPnlUnits: null,
      principalUnavailable: true,
      coverage: { status: 'unavailable', indexedThroughLedger: null },
    })

    const netErr = await readOwnerPnl({
      owner: OWNER,
      network: NETWORK,
      fetchImpl: async () => {
        throw new Error('Failed to fetch')
      },
    })
    expect(netErr.state).toBe('unavailable')
    expect(netErr.principalRemainingUnits).toBeNull()
    expect(netErr.principalUnavailable).toBe(true)

    const badShape = await readOwnerPnl({
      owner: OWNER,
      network: NETWORK,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async json() {
          return { owner: 'WRONG', network: NETWORK }
        },
      }),
    })
    expect(badShape.state).toBe('unavailable')
    expect(badShape.principalUnavailable).toBe(true)
  })
})

describe('pnlClient.syncOwnerPnlTx', () => {
  it('posts ONLY { networkId, txHash } with SEP-10 bearer token', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      async json() {
        return { ok: true, networkId: NETWORK, txHash: TX_1, insertedCount: 1, skippedCount: 0 }
      },
    }))

    const res = await syncOwnerPnlTx({
      networkId: NETWORK,
      txHash: TX_1,
      token: 'sep10.jwt.token',
      fetchImpl,
    })
    expect(res).toMatchObject({ ok: true, status: 200, insertedCount: 1 })
    expect(fetchImpl).toHaveBeenCalledWith(
      '/api/agent-index/pnl-sync',
      expect.objectContaining({
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer sep10.jwt.token',
        },
        body: JSON.stringify({ networkId: NETWORK, txHash: TX_1 }),
      })
    )
  })
})

describe('hydration into readOwnerMoney and unifiedHistory', () => {
  it('hydrates complete persistent PnL ledger into readOwnerMoney / aggregateOwnerPositions', async () => {
    const discovery = {
      status: 'complete',
      owner: OWNER,
      networkId: NETWORK,
      agents: [
        {
          address: AGENT_1,
          scopeReadStatus: 'ok',
          vault: VAULT,
          revoked: false,
          expiry: 0,
          authorized: true,
          baseChildren: [],
        },
      ],
    }

    const pnlLedger = {
      state: 'complete',
      owner: OWNER,
      network: NETWORK,
      principalRemainingUnits: '1000000000', // 100 USDC
      totalDepositedUnits: '1000000000',
      totalWithdrawnUnits: '0',
      realizedPnlUnits: '0',
      principalUnavailable: false,
      byAgent: [],
      events: [],
      coverage: { status: 'complete', indexedThroughLedger: 5000 },
    }

    const money = await readOwnerMoney({
      owner: OWNER,
      discovery,
      pnlLedger,
      stellar: {
        readPricePerShare: async () => 10_500_000n, // 1.05 PPS -> 105 USDC current value
        readVaultShares: async () => 1000_000_000n,
        readTokenBalance: async () => 0n,
        readSupplyAprBps: async () => 450,
      },
    })

    const agg = aggregateOwnerPositions(money)
    expect(agg.pnl).toMatchObject({
      state: 'complete',
      principalRemainingUnits: '1000000000',
      realizedPnlUnits: '0',
      principalUnavailable: false,
    })
    // Unrealized earned = 105 USDC - 100 USDC = 5 USDC (50_000_000 units)
    expect(agg.earned).toMatchObject({
      state: 'known',
      source: 'pnl-ledger',
      amount: { token: 'USDC', units: '50000000', decimals: 7 },
    })
  })

  it('fails closed to unavailable in aggregateOwnerPositions when pnlLedger is partial or unavailable', async () => {
    const discovery = {
      status: 'complete',
      owner: OWNER,
      networkId: NETWORK,
      agents: [
        {
          address: AGENT_1,
          scopeReadStatus: 'ok',
          vault: VAULT,
          revoked: false,
          expiry: 0,
          authorized: true,
          baseChildren: [],
        },
      ],
    }

    const money = await readOwnerMoney({
      owner: OWNER,
      discovery,
      pnlLedger: {
        state: 'unavailable',
        principalRemainingUnits: null,
        totalDepositedUnits: null,
        totalWithdrawnUnits: null,
        realizedPnlUnits: null,
        principalUnavailable: true,
        byAgent: [],
        coverage: { status: 'unavailable', indexedThroughLedger: null },
      },
      stellar: {
        readPricePerShare: async () => 10_500_000n,
        readVaultShares: async () => 1000_000_000n,
        readTokenBalance: async () => 0n,
        readSupplyAprBps: async () => 450,
      },
    })

    const agg = aggregateOwnerPositions(money)
    expect(agg.earned).toEqual({ state: 'unavailable', amount: null })
    expect(agg.pnl.state).toBe('unavailable')
    expect(agg.pnl.principalRemainingUnits).toBeNull()
  })

  it('hydrates persistent PnL events into unifiedHistory and surfaces unavailable honestly', async () => {
    const rows = normalizePnlEventRows([
      {
        txHash: TX_1,
        eventIndex: 0,
        eventType: 'redeem',
        agentAddress: AGENT_1,
        assetsUnits: '255000000',
        closedAt: '2026-07-22T15:00:00.000Z',
      },
    ])
    expect(rows[0]).toMatchObject({
      kind: 'withdraw',
      label: 'Vault redeem',
      hash: TX_1,
      status: 'confirmed',
    })
    expect(rows[0].detail).toContain('25.50 USDC')

    const activityOk = await fetchUnifiedActivity({
      owner: OWNER,
      deps: {
        fetchHistory: async () => [],
        getTransactions: () => [],
        loadDepositLedger: () => [],
        fetchAgents: async () => ({ status: 'complete', agents: [] }),
        fetchKeeper: async () => [],
        readOwnerPnl: async () => ({
          state: 'complete',
          principalUnavailable: false,
          events: [
            {
              txHash: TX_1,
              eventIndex: 0,
              eventType: 'deposit',
              agentAddress: AGENT_1,
              assetsUnits: '100000000',
              closedAt: '2026-07-22T15:00:00.000Z',
            },
          ],
        }),
      },
    })
    expect(activityOk.sources.pnl).toBe('ok')
    expect(activityOk.rows).toHaveLength(1)
    expect(activityOk.rows[0].source).toBe('pnl')

    const activityUnavailable = await fetchUnifiedActivity({
      owner: OWNER,
      deps: {
        fetchHistory: async () => [],
        getTransactions: () => [],
        loadDepositLedger: () => [],
        fetchAgents: async () => ({ status: 'complete', agents: [] }),
        fetchKeeper: async () => [],
        readOwnerPnl: async () => ({
          state: 'unavailable',
          principalUnavailable: true,
          events: [],
        }),
      },
    })
    expect(activityUnavailable.sources.pnl).toBe('unavailable')
    expect(activityUnavailable.partial).toBe(true)
  })
})

describe('pnlClient.describePnlLedger', () => {
  const ledger = (overrides = {}) => ({
    principalRemainingUnits: '1000000000',
    realizedPnlUnits: '50000000',
    principalUnavailable: false,
    coverage: { status: 'complete' },
    ...overrides,
  })

  it('formats a complete ledger with exact units and a signed gain', () => {
    expect(describePnlLedger(ledger())).toEqual({ principal: '100 USDC', realized: '+5 USDC' })
  })

  it('keeps a loss negative, a zero unsigned, and large units exact', () => {
    expect(describePnlLedger(ledger({ realizedPnlUnits: '-12500000' })).realized).toBe('-1.25 USDC')
    expect(describePnlLedger(ledger({ realizedPnlUnits: '0' })).realized).toBe('0 USDC')
    expect(
      describePnlLedger(ledger({ principalRemainingUnits: '90071992547409931' })).principal
    ).toBe('9007199254.7409931 USDC')
  })

  it.each([
    ['a missing ledger', null],
    ['partial coverage', ledger({ coverage: { status: 'partial' } })],
    ['unavailable coverage', ledger({ coverage: { status: 'unavailable' } })],
    ['unavailable principal', ledger({ principalUnavailable: true })],
    ['malformed units', ledger({ principalRemainingUnits: '1.5', realizedPnlUnits: 'abc' })],
  ])('shows no figure for %s', (_label, value) => {
    expect(describePnlLedger(value)).toEqual({ principal: null, realized: null })
  })
})
