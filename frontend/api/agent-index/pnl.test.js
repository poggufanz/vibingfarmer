import { describe, it, expect, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import { Address, Keypair, nativeToScVal, StrKey, xdr } from '@stellar/stellar-sdk'
import { createAgentIndexStore } from './store.js'
import {
  aggregateOwnerPnl,
  decodeVaultPositionEvent,
  extractVaultEventsFromTransaction,
  ingestVaultPositionEventsPage,
  vaultPnlCoverage,
} from './pnl.js'
import { handlePnlRead, handlePnlSync } from './handler.js'
import agentIndexRoute, { buildVaultEventSource, createPnlOwnerResolver } from '../agent-index.js'
import { signJwt } from '../vf/_jwt.js'
import { symbolScVal } from '../../src/stellar/scval.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const MIGRATIONS_DIR = join(__dirname, '..', '..', 'migrations')
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')

const ALL_MIGRATIONS = [
  '0001_vf_gate.sql',
  '0002_agent_index.sql',
  '0003_agent_index_bounds.sql',
  '0004_agent_associations.sql',
  '0005_execution_receipts.sql',
  '0006_base_child_intents.sql',
  '0007_agent_membership_owner_pages.sql',
  '0008_base_recovery_evidence.sql',
  '0009_base_recovery_lease_token_digest.sql',
  '0010_vf_cross_rate_limits.sql',
  '0011_faucet_daily_spend.sql',
  '0012_pnl_ledger.sql',
]

function sqliteD1(sqlite) {
  function bound(sql, args) {
    return {
      run() {
        const info = sqlite.prepare(sql).run(...args)
        return { success: true, meta: { changes: info.changes, last_row_id: info.lastInsertRowid } }
      },
      first(column) {
        const row = sqlite.prepare(sql).get(...args)
        if (!row) return null
        return column ? row[column] : row
      },
      all() {
        const rows = sqlite.prepare(sql).all(...args)
        return { success: true, results: rows }
      },
    }
  }
  return {
    prepare(sql) {
      return { bind: (...args) => bound(sql, args) }
    },
    batch(statements) {
      sqlite.exec('BEGIN')
      try {
        const results = statements.map((s) => s.run())
        sqlite.exec('COMMIT')
        return results
      } catch (err) {
        sqlite.exec('ROLLBACK')
        throw err
      }
    },
    _raw: sqlite,
  }
}

function createRealMigratedDb() {
  const sqlite = new DatabaseSync(':memory:')
  for (const file of ALL_MIGRATIONS) {
    sqlite.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'))
  }
  return sqliteD1(sqlite)
}

const NETWORK = 'stellar-testnet'
const VAULT = 'CDWHNHIHOGBPXAK23NCU37BCXRRHCNNCEG6IPE4Q7FXBYLTJ7UYYKM77'
const OTHER_VAULT = 'CBZNITAPHCLSPEXC3UKIERYRUJR56GISM2G2Z5XD6KZH3U4ZZ76XNQOU'
const ROUTER = 'CB675TTSFM6COTGHGB7K2I7IODPQ3HTHOTTTXU2LJHXXNGTS45NOTRSE'
const OWNER_A = Keypair.random().publicKey()
const OWNER_B = Keypair.random().publicKey()
const AGENT_1 = StrKey.encodeContract(Buffer.alloc(32, 0x11))
const AGENT_2 = StrKey.encodeContract(Buffer.alloc(32, 0x22))
const AGENT_B = StrKey.encodeContract(Buffer.alloc(32, 0x33))
const UNMAPPED_AGENT = StrKey.encodeContract(Buffer.alloc(32, 0x44))

const TX_1 = '1'.repeat(64)
const TX_2 = '2'.repeat(64)
const TX_3 = '3'.repeat(64)
const TX_4 = '4'.repeat(64)

function depositScVal({ holder, amount, shares }) {
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: symbolScVal('amount'),
      val: nativeToScVal(BigInt(amount), { type: 'i128' }),
    }),
    new xdr.ScMapEntry({
      key: symbolScVal('holder'),
      val: new Address(holder).toScVal(),
    }),
    new xdr.ScMapEntry({
      key: symbolScVal('shares'),
      val: nativeToScVal(BigInt(shares), { type: 'i128' }),
    }),
  ])
}

function redeemScVal({ holder, shares, assets }) {
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: symbolScVal('assets'),
      val: nativeToScVal(BigInt(assets), { type: 'i128' }),
    }),
    new xdr.ScMapEntry({
      key: symbolScVal('holder'),
      val: new Address(holder).toScVal(),
    }),
    new xdr.ScMapEntry({
      key: symbolScVal('shares'),
      val: nativeToScVal(BigInt(shares), { type: 'i128' }),
    }),
  ])
}

function makeContractEventXdr({ contractId, topicName, valueScVal }) {
  return new xdr.ContractEvent({
    ext: new xdr.ExtensionPoint(0),
    contractId: Buffer.from(StrKey.decodeContract(contractId)),
    type: xdr.ContractEventType.contract(),
    body: new xdr.ContractEventBody(
      0,
      new xdr.ContractEventV0({
        topics: [symbolScVal(topicName)],
        data: valueScVal,
      })
    ),
  })
}

function makeGetEventsRecord({
  contractId = VAULT,
  topicName,
  valueScVal,
  ledger,
  txHash,
  id,
  ledgerClosedAt = '2026-07-22T12:00:00Z',
}) {
  return {
    contractId,
    topic: [symbolScVal(topicName)],
    value: valueScVal,
    ledger,
    txHash,
    id: id ?? `${String(ledger).padStart(10, '0')}-0000000000`,
    ledgerClosedAt,
  }
}

async function seedMembership(store, { agentAddress, ownerAddress, creationLedger = 100 }) {
  await store.upsertMembership({
    networkId: NETWORK,
    agentAddress,
    ownerAddress,
    creatorAddress: ROUTER,
    schemaVersion: 1,
    kind: 'deposit',
    creationLedger,
    creationTx: 'a'.repeat(64),
    grantTxHash: 'a'.repeat(64),
    runId: `${NETWORK}:${ROUTER}:${'a'.repeat(64)}`,
    runOrdinal: 0,
    provenance: { source: 'router-event' },
  })
}

function mockRes() {
  const headers = {}
  let body = ''
  return {
    statusCode: 200,
    headers,
    setHeader(k, v) {
      headers[k.toLowerCase()] = v
    },
    end(chunk = '') {
      body += chunk
    },
    json() {
      return JSON.parse(body || '{}')
    },
  }
}

describe('0012_pnl_ledger.sql real SQLite schema & constraints', () => {
  let db
  let store

  beforeEach(() => {
    db = createRealMigratedDb()
    store = createAgentIndexStore(db)
  })

  it('applies cleanly on top of 0001..0011 and enforces CHECK, UNIQUE, and append-only triggers', async () => {
    // Reject invalid event_type
    expect(() =>
      db._raw
        .prepare(
          `INSERT INTO vault_position_events
           (network_id, owner_address, agent_address, vault_address, event_type, assets_units, shares_units, ledger_seq, tx_hash, event_index, source, created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
        )
        .run(
          NETWORK,
          OWNER_A,
          AGENT_1,
          VAULT,
          'transfer',
          '100',
          '100',
          100,
          TX_1,
          0,
          'chain-indexed',
          '2026-07-22T00:00:00Z'
        )
    ).toThrow(/CHECK/)

    // Reject invalid source
    expect(() =>
      db._raw
        .prepare(
          `INSERT INTO vault_position_events
           (network_id, owner_address, agent_address, vault_address, event_type, assets_units, shares_units, ledger_seq, tx_hash, event_index, source, created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
        )
        .run(
          NETWORK,
          OWNER_A,
          AGENT_1,
          VAULT,
          'deposit',
          '100',
          '100',
          100,
          TX_1,
          0,
          'client-claimed',
          '2026-07-22T00:00:00Z'
        )
    ).toThrow(/CHECK/)

    // Reject non-integer decimal assets_units
    expect(() =>
      db._raw
        .prepare(
          `INSERT INTO vault_position_events
           (network_id, owner_address, agent_address, vault_address, event_type, assets_units, shares_units, ledger_seq, tx_hash, event_index, source, created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
        )
        .run(
          NETWORK,
          OWNER_A,
          AGENT_1,
          VAULT,
          'deposit',
          '10.5',
          '100',
          100,
          TX_1,
          0,
          'chain-indexed',
          '2026-07-22T00:00:00Z'
        )
    ).toThrow(/CHECK/)

    // Insert valid event
    const res1 = await store.insertVaultPositionEvents({
      events: [
        {
          networkId: NETWORK,
          ownerAddress: OWNER_A,
          agentAddress: AGENT_1,
          vaultAddress: VAULT,
          eventType: 'deposit',
          assetsUnits: '100000000',
          sharesUnits: '100000000',
          ppsUnits: '10000000',
          ledgerSeq: 500,
          closedAt: '2026-07-22T12:00:00.000Z',
          txHash: TX_1,
          eventIndex: 0,
          source: 'chain-indexed',
          createdAt: '2026-07-22T12:00:01.000Z',
        },
      ],
    })
    expect(res1).toEqual({ insertedCount: 1, skippedCount: 0 })

    // Direct duplicate INSERT violates UNIQUE(network_id, tx_hash, event_index)
    expect(() =>
      db._raw
        .prepare(
          `INSERT INTO vault_position_events
           (network_id, owner_address, agent_address, vault_address, event_type, assets_units, shares_units, ledger_seq, tx_hash, event_index, source, created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
        )
        .run(
          NETWORK,
          OWNER_A,
          AGENT_1,
          VAULT,
          'deposit',
          '100000000',
          '100000000',
          500,
          TX_1,
          0,
          'rpc-verified',
          '2026-07-22T12:00:02Z'
        )
    ).toThrow(/UNIQUE/)

    // Append-only triggers block UPDATE and DELETE
    expect(() =>
      db._raw.prepare(`UPDATE vault_position_events SET assets_units = '999' WHERE id = 1`).run()
    ).toThrow(/append-only/)
    expect(() => db._raw.prepare(`DELETE FROM vault_position_events WHERE id = 1`).run()).toThrow(
      /append-only/
    )
  })
})

describe('vault event indexer & idempotency (real SQLite)', () => {
  let db
  let store

  beforeEach(async () => {
    db = createRealMigratedDb()
    store = createAgentIndexStore(db)
    await seedMembership(store, { agentAddress: AGENT_1, ownerAddress: OWNER_A })
    await seedMembership(store, { agentAddress: AGENT_2, ownerAddress: OWNER_A })
  })

  it('decodes autofarm_vault Deposit (amount) and Redeem (assets) ScVals accurately', () => {
    const dep = decodeVaultPositionEvent(
      makeGetEventsRecord({
        topicName: 'vault_deposit',
        valueScVal: depositScVal({ holder: AGENT_1, amount: 50_0000000n, shares: 48_0000000n }),
        ledger: 1000,
        txHash: TX_1,
      })
    )
    expect(dep.matched).toBe(true)
    expect(dep.decoded).toMatchObject({
      eventType: 'deposit',
      agentAddress: AGENT_1,
      vaultAddress: VAULT,
      assetsUnits: '500000000',
      sharesUnits: '480000000',
      ledgerSeq: 1000,
      txHash: TX_1,
    })

    const red = decodeVaultPositionEvent(
      makeGetEventsRecord({
        topicName: 'vault_redeem',
        valueScVal: redeemScVal({ holder: AGENT_1, shares: 24_0000000n, assets: 26_0000000n }),
        ledger: 1010,
        txHash: TX_2,
      })
    )
    expect(red.matched).toBe(true)
    expect(red.decoded).toMatchObject({
      eventType: 'redeem',
      agentAddress: AGENT_1,
      assetsUnits: '260000000',
      sharesUnits: '240000000',
    })
  })

  it('indexes vault events idempotently and converges with rpc-verified sync without double-counting', async () => {
    // 1. Pre-insert via rpc-verified pnl-sync
    const txResponse = {
      status: 'SUCCESS',
      ledger: 1000,
      createdAt: 1784721600,
      txHash: TX_1,
      events: {
        contractEventsXdr: [
          [
            makeContractEventXdr({
              contractId: VAULT,
              topicName: 'vault_deposit',
              valueScVal: depositScVal({
                holder: AGENT_1,
                amount: 100_0000000n,
                shares: 100_0000000n,
              }),
            }),
          ],
        ],
      },
    }
    const sync1 = await handlePnlSync({
      body: { networkId: NETWORK, txHash: TX_1 },
      jwtPayload: { sub: OWNER_A },
      configuredNetworkId: NETWORK,
      vaultAddresses: [VAULT],
      store,
      transactionReader: async () => txResponse,
    })
    expect(sync1.status).toBe(200)
    expect(sync1.body).toMatchObject({ ok: true, insertedCount: 1, skippedCount: 0 })

    // 2. Duplicate pnl-sync call is strictly idempotent
    const sync2 = await handlePnlSync({
      body: { networkId: NETWORK, txHash: TX_1 },
      jwtPayload: { sub: OWNER_A },
      configuredNetworkId: NETWORK,
      vaultAddresses: [VAULT],
      store,
      transactionReader: async () => txResponse,
    })
    expect(sync2.status).toBe(200)
    expect(sync2.body).toMatchObject({ ok: true, insertedCount: 0, skippedCount: 1 })

    // 3. Chain indexer later scans ledger 1000 including TX_1 + a new TX_2
    const eventSource = {
      providerId: 'soroban-rpc',
      endpointClass: 'live',
      oldestAvailableLedger: 900,
      latestAvailableLedger: 1010,
      async getEvents() {
        return {
          events: [
            makeGetEventsRecord({
              topicName: 'vault_deposit',
              valueScVal: depositScVal({
                holder: AGENT_1,
                amount: 100_0000000n,
                shares: 100_0000000n,
              }),
              ledger: 1000,
              txHash: TX_1,
            }),
            makeGetEventsRecord({
              topicName: 'vault_deposit',
              valueScVal: depositScVal({
                holder: AGENT_2,
                amount: 50_0000000n,
                shares: 50_0000000n,
              }),
              ledger: 1005,
              txHash: TX_2,
            }),
          ],
          cursor: null,
          scannedThroughLedger: 1010,
          latestLedger: 1010,
        }
      },
    }

    const idxRes = await ingestVaultPositionEventsPage({
      networkId: NETWORK,
      vaultAddress: VAULT,
      coverageStartLedger: 950,
      store,
      eventSource,
      finalizedLedger: 1008,
    })
    expect(idxRes.status).toBe('committed')

    // Read PnL — TX_1 must NOT be double-counted!
    const readRes = await handlePnlRead({
      networkId: NETWORK,
      configuredNetworkId: NETWORK,
      owner: OWNER_A,
      vaultAddresses: [VAULT],
      store,
    })
    expect(readRes.status).toBe(200)
    expect(readRes.body).toMatchObject({
      owner: OWNER_A,
      network: NETWORK,
      totalDepositedUnits: '1500000000',
      totalWithdrawnUnits: '0',
      principalRemainingUnits: '1500000000',
      realizedPnlUnits: '0',
      principalUnavailable: false,
      coverage: { status: 'complete', indexedThroughLedger: 1010 },
    })
  })

  it('records an explicit gap (partial coverage) when a C... agent has no membership row', async () => {
    const eventSource = {
      providerId: 'soroban-rpc',
      endpointClass: 'live',
      oldestAvailableLedger: 900,
      latestAvailableLedger: 1010,
      async getEvents() {
        return {
          events: [
            makeGetEventsRecord({
              topicName: 'vault_deposit',
              valueScVal: depositScVal({
                holder: UNMAPPED_AGENT,
                amount: 25_0000000n,
                shares: 25_0000000n,
              }),
              ledger: 1002,
              txHash: TX_3,
            }),
          ],
          cursor: null,
          scannedThroughLedger: 1010,
          latestLedger: 1010,
        }
      },
    }

    const idxRes = await ingestVaultPositionEventsPage({
      networkId: NETWORK,
      vaultAddress: VAULT,
      coverageStartLedger: 950,
      store,
      eventSource,
      finalizedLedger: 1008,
    })
    expect(idxRes.unmappedCount).toBe(1)

    const gaps = await store.readVaultPnlGaps({ networkId: NETWORK })
    expect(gaps).toHaveLength(1)
    expect(gaps[0]).toMatchObject({
      fromLedger: 1002,
      throughLedger: 1002,
      reason: 'unmapped-agent-membership',
      status: 'open',
    })

    const readRes = await handlePnlRead({
      networkId: NETWORK,
      configuredNetworkId: NETWORK,
      owner: OWNER_A,
      vaultAddresses: [VAULT],
      store,
    })
    expect(readRes.status).toBe(200)
    expect(readRes.body.coverage.status).toBe('partial')
    expect(readRes.body.principalUnavailable).toBe(true)
    expect(readRes.body.principalRemainingUnits).toBeNull()
    expect(readRes.body.realizedPnlUnits).toBeNull()
  })
})

describe('POST /api/agent-index/pnl-sync security & anti-spoofing', () => {
  let db
  let store

  beforeEach(async () => {
    db = createRealMigratedDb()
    store = createAgentIndexStore(db)
    await seedMembership(store, { agentAddress: AGENT_1, ownerAddress: OWNER_A })
    await seedMembership(store, { agentAddress: AGENT_B, ownerAddress: OWNER_B })
  })

  it('rejects missing or invalid SEP-10 JWT with 401', async () => {
    const res1 = await handlePnlSync({
      body: { networkId: NETWORK, txHash: TX_1 },
      jwtPayload: null,
      configuredNetworkId: NETWORK,
      vaultAddresses: [VAULT],
      store,
      transactionReader: async () => ({ status: 'SUCCESS' }),
    })
    expect(res1.status).toBe(401)

    // Also test real route middleware with requireJwt
    const req = {
      method: 'POST',
      url: '/api/agent-index/pnl-sync',
      headers: { authorization: 'Bearer invalid-token' },
      body: { networkId: NETWORK, txHash: TX_1 },
      env: {
        VF_DB: db,
        VF_JWT_SECRET: 'test-jwt-secret-32-bytes-minimum!!',
        SOROBAN_VAULT_ADDRESS: VAULT,
      },
    }
    const res = mockRes()
    await agentIndexRoute(req, res, { rateLimitImpl: async () => true })
    expect(res.statusCode).toBe(401)
  })

  it('blocks BOLA: valid JWT for owner A cannot sync owner B agent tx (403)', async () => {
    const txForOwnerB = {
      status: 'SUCCESS',
      ledger: 2000,
      createdAt: 1784721600,
      txHash: TX_1,
      events: {
        contractEventsXdr: [
          [
            makeContractEventXdr({
              contractId: VAULT,
              topicName: 'vault_deposit',
              valueScVal: depositScVal({
                holder: AGENT_B,
                amount: 50_0000000n,
                shares: 50_0000000n,
              }),
            }),
          ],
        ],
      },
    }

    const res = await handlePnlSync({
      body: { networkId: NETWORK, txHash: TX_1 },
      jwtPayload: { sub: OWNER_A },
      configuredNetworkId: NETWORK,
      vaultAddresses: [VAULT],
      store,
      transactionReader: async () => txForOwnerB,
    })
    expect(res.status).toBe(403)
    expect(res.body.code).toBe('PNL_SYNC_FORBIDDEN')

    // Confirm nothing was written to DB
    const eventsA = await store.readOwnerVaultPositionEvents({ networkId: NETWORK, owner: OWNER_A })
    const eventsB = await store.readOwnerVaultPositionEvents({ networkId: NETWORK, owner: OWNER_B })
    expect(eventsA).toHaveLength(0)
    expect(eventsB).toHaveLength(0)
  })

  it('ignores spoofed assets_units/shares_units/owner in request body and persists RPC-verified values', async () => {
    const realTx = {
      status: 'SUCCESS',
      ledger: 2100,
      createdAt: 1784721600,
      txHash: TX_2,
      events: {
        contractEventsXdr: [
          [
            makeContractEventXdr({
              contractId: VAULT,
              topicName: 'vault_deposit',
              valueScVal: depositScVal({
                holder: AGENT_1,
                amount: 12_3456789n,
                shares: 11_0000000n,
              }),
            }),
          ],
        ],
      },
    }

    const res = await handlePnlSync({
      body: {
        networkId: NETWORK,
        txHash: TX_2,
        // Spoofed fields — MUST be ignored
        assets_units: '999999999999',
        shares_units: '1',
        owner: OWNER_B,
        owner_address: OWNER_B,
        source: 'chain-indexed',
      },
      jwtPayload: { sub: OWNER_A },
      configuredNetworkId: NETWORK,
      vaultAddresses: [VAULT],
      store,
      transactionReader: async () => realTx,
    })
    expect(res.status).toBe(200)
    expect(res.body.insertedCount).toBe(1)

    const stored = await store.readOwnerVaultPositionEvents({ networkId: NETWORK, owner: OWNER_A })
    expect(stored).toHaveLength(1)
    expect(stored[0]).toMatchObject({
      ownerAddress: OWNER_A,
      agentAddress: AGENT_1,
      assetsUnits: '123456789',
      sharesUnits: '110000000',
      source: 'rpc-verified',
    })
  })

  it('rejects failed tx and wrong autofarm_vault contract address with 422', async () => {
    const failedRes = await handlePnlSync({
      body: { networkId: NETWORK, txHash: TX_1 },
      jwtPayload: { sub: OWNER_A },
      configuredNetworkId: NETWORK,
      vaultAddresses: [VAULT],
      store,
      transactionReader: async () => ({ status: 'FAILED', ledger: 2100 }),
    })
    expect(failedRes.status).toBe(422)
    expect(failedRes.body.code).toBe('PNL_TX_NOT_SUCCESSFUL')

    const wrongVaultTx = {
      status: 'SUCCESS',
      ledger: 2101,
      createdAt: 1784721600,
      txHash: TX_3,
      events: {
        contractEventsXdr: [
          [
            makeContractEventXdr({
              contractId: OTHER_VAULT,
              topicName: 'vault_deposit',
              valueScVal: depositScVal({
                holder: AGENT_1,
                amount: 10_0000000n,
                shares: 10_0000000n,
              }),
            }),
          ],
        ],
      },
    }
    const wrongVaultRes = await handlePnlSync({
      body: { networkId: NETWORK, txHash: TX_3 },
      jwtPayload: { sub: OWNER_A },
      configuredNetworkId: NETWORK,
      vaultAddresses: [VAULT],
      store,
      transactionReader: async () => wrongVaultTx,
    })
    expect(wrongVaultRes.status).toBe(422)
    expect(wrongVaultRes.body.code).toBe('PNL_NO_VAULT_POSITION_EVENTS')
  })

  it('returns clean 504 on RPC timeout and 503 on RPC outage without corrupting DB', async () => {
    const timeoutRes = await handlePnlSync({
      body: { networkId: NETWORK, txHash: TX_1 },
      jwtPayload: { sub: OWNER_A },
      configuredNetworkId: NETWORK,
      vaultAddresses: [VAULT],
      store,
      rpcTimeoutMs: 20,
      transactionReader: () => new Promise((resolve) => setTimeout(resolve, 200)),
    })
    expect(timeoutRes.status).toBe(504)
    expect(timeoutRes.body.code).toBe('PNL_RPC_TIMEOUT')

    const outageRes = await handlePnlSync({
      body: { networkId: NETWORK, txHash: TX_1 },
      jwtPayload: { sub: OWNER_A },
      configuredNetworkId: NETWORK,
      vaultAddresses: [VAULT],
      store,
      transactionReader: async () => {
        throw new Error('ECONNREFUSED secret-internal-host')
      },
    })
    expect(outageRes.status).toBe(503)
    expect(outageRes.body.code).toBe('PNL_RPC_UNAVAILABLE')
    expect(JSON.stringify(outageRes.body)).not.toContain('secret-internal-host')

    const stored = await store.readOwnerVaultPositionEvents({ networkId: NETWORK, owner: OWNER_A })
    expect(stored).toHaveLength(0)
  })

  it('authenticates a valid SEP-10 JWT via route handler and rejects invalid body', async () => {
    const secret = 'test-jwt-secret-32-bytes-minimum!!'
    const token = await signJwt({ sub: OWNER_A }, secret, 300)
    const req = {
      method: 'POST',
      url: '/api/agent-index/pnl-sync',
      headers: { authorization: `Bearer ${token}` },
      body: { networkId: NETWORK, txHash: 'not-a-64-hex-hash' },
      env: {
        VF_DB: db,
        VF_JWT_SECRET: secret,
        SOROBAN_VAULT_ADDRESS: VAULT,
      },
    }
    const res = mockRes()
    await agentIndexRoute(req, res, { rateLimitImpl: async () => true })
    expect(res.statusCode).toBe(400)
    expect(res.json().code).toBe('PNL_INVALID_TX_HASH')
  })
})

describe('Exact BigInt PnL & principal ledger math', () => {
  const completeCoverage = {
    status: 'complete',
    indexedThroughLedger: 5000,
    finalizedThroughLedger: 4998,
    contiguous: true,
    openGapCount: 0,
  }

  it('handles multiple deposits + partial redeem with exact BigInt ceiling division', () => {
    // Deposit 1: 60_000_000 (6 USDC) for 2 shares
    // Deposit 2: 40_000_000 (4 USDC) for 1 share  => total principal = 100_000_000, shares = 3
    // Partial redeem: 1 share for 38_000_000 (3.8 USDC)
    // remainingShares = 2, sharesBefore = 3
    // nextPrincipal = ceil(100_000_000 * 2 / 3) = (200_000_000 + 2) / 3 = 66_666_667
    // costBasisExited = 100_000_000 - 66_666_667 = 33_333_333
    // realizedPnl = 38_000_000 - 33_333_333 = 4_666_667
    const out = aggregateOwnerPnl({
      owner: OWNER_A,
      network: NETWORK,
      coverage: completeCoverage,
      events: [
        {
          txHash: TX_1,
          eventIndex: 0,
          eventType: 'deposit',
          agentAddress: AGENT_1,
          vaultAddress: VAULT,
          assetsUnits: '60000000',
          sharesUnits: '2',
          ledgerSeq: 100,
          source: 'chain-indexed',
        },
        {
          txHash: TX_2,
          eventIndex: 0,
          eventType: 'deposit',
          agentAddress: AGENT_1,
          vaultAddress: VAULT,
          assetsUnits: '40000000',
          sharesUnits: '1',
          ledgerSeq: 110,
          source: 'chain-indexed',
        },
        {
          txHash: TX_3,
          eventIndex: 0,
          eventType: 'redeem',
          agentAddress: AGENT_1,
          vaultAddress: VAULT,
          assetsUnits: '38000000',
          sharesUnits: '1',
          ledgerSeq: 120,
          source: 'chain-indexed',
        },
      ],
    })

    expect(out.principalUnavailable).toBe(false)
    expect(out.principalRemainingUnits).toBe('66666667')
    expect(out.totalDepositedUnits).toBe('100000000')
    expect(out.totalWithdrawnUnits).toBe('38000000')
    expect(out.realizedPnlUnits).toBe('4666667')
    expect(out.byAgent).toHaveLength(1)
    expect(out.byAgent[0]).toMatchObject({
      agentAddress: AGENT_1,
      status: 'active',
      sharesRemainingUnits: '2',
      principalRemainingUnits: '66666667',
      realizedPnlUnits: '4666667',
    })
  })

  it('retains full-exited agents in byAgent[] with exact positive and negative realizedPnlUnits', () => {
    const out = aggregateOwnerPnl({
      owner: OWNER_A,
      network: NETWORK,
      coverage: completeCoverage,
      events: [
        // AGENT_1: deposit 100 USDC, full redeem 112.5 USDC => +12.5 USDC gain
        {
          txHash: TX_1,
          eventIndex: 0,
          eventType: 'deposit',
          agentAddress: AGENT_1,
          vaultAddress: VAULT,
          assetsUnits: '1000000000',
          sharesUnits: '1000000000',
          ledgerSeq: 200,
          source: 'chain-indexed',
        },
        {
          txHash: TX_2,
          eventIndex: 0,
          eventType: 'redeem',
          agentAddress: AGENT_1,
          vaultAddress: VAULT,
          assetsUnits: '1125000000',
          sharesUnits: '1000000000',
          ledgerSeq: 210,
          source: 'chain-indexed',
        },
        // AGENT_2: deposit 100 USDC, full redeem 85 USDC => -15 USDC loss
        {
          txHash: TX_3,
          eventIndex: 0,
          eventType: 'deposit',
          agentAddress: AGENT_2,
          vaultAddress: VAULT,
          assetsUnits: '1000000000',
          sharesUnits: '1000000000',
          ledgerSeq: 220,
          source: 'chain-indexed',
        },
        {
          txHash: TX_4,
          eventIndex: 0,
          eventType: 'redeem',
          agentAddress: AGENT_2,
          vaultAddress: VAULT,
          assetsUnits: '850000000',
          sharesUnits: '1000000000',
          ledgerSeq: 230,
          source: 'chain-indexed',
        },
      ],
    })

    expect(out.principalUnavailable).toBe(false)
    expect(out.principalRemainingUnits).toBe('0')
    expect(out.totalDepositedUnits).toBe('2000000000')
    expect(out.totalWithdrawnUnits).toBe('1975000000')
    // Net realized PnL: +125_000_000 - 150_000_000 = -25_000_000
    expect(out.realizedPnlUnits).toBe('-25000000')
    expect(out.byAgent).toHaveLength(2)

    const byAddr = Object.fromEntries(out.byAgent.map((a) => [a.agentAddress, a]))
    expect(byAddr[AGENT_1]).toMatchObject({
      status: 'exited',
      sharesRemainingUnits: '0',
      principalRemainingUnits: '0',
      realizedPnlUnits: '125000000',
    })
    expect(byAddr[AGENT_2]).toMatchObject({
      status: 'exited',
      sharesRemainingUnits: '0',
      principalRemainingUnits: '0',
      realizedPnlUnits: '-150000000',
    })
  })

  it('sets coverage.status=partial and principalUnavailable=true on missing prior deposit', () => {
    const out = aggregateOwnerPnl({
      owner: OWNER_A,
      network: NETWORK,
      coverage: completeCoverage,
      events: [
        // Redeem with no prior deposit
        {
          txHash: TX_1,
          eventIndex: 0,
          eventType: 'redeem',
          agentAddress: AGENT_1,
          vaultAddress: VAULT,
          assetsUnits: '500000000',
          sharesUnits: '500000000',
          ledgerSeq: 300,
          source: 'chain-indexed',
        },
      ],
    })

    expect(out.coverage.status).toBe('partial')
    expect(out.coverage.missingPriorDeposit).toBe(true)
    expect(out.principalUnavailable).toBe(true)
    expect(out.principalRemainingUnits).toBeNull()
    expect(out.realizedPnlUnits).toBeNull()
    expect(out.byAgent[0].principalUnavailable).toBe(true)
    expect(out.byAgent[0].principalRemainingUnits).toBeNull()
  })

  it('returns 503 unavailable when D1 store is absent on GET /api/agent-index/pnl', async () => {
    const res = await handlePnlRead({
      networkId: NETWORK,
      configuredNetworkId: NETWORK,
      owner: OWNER_A,
      vaultAddresses: [VAULT],
      store: null,
    })
    expect(res.status).toBe(503)
    expect(res.body.coverage.status).toBe('unavailable')
    expect(res.body.principalUnavailable).toBe(true)
    expect(res.body.principalRemainingUnits).toBeNull()
  })

  it('reports partial coverage when vault cursor has never been indexed', () => {
    const cov = vaultPnlCoverage({
      vaultAddresses: [VAULT],
      cursors: [],
      gaps: [],
    })
    expect(cov.status).toBe('partial')
    expect(cov.indexedThroughLedger).toBeNull()
  })
})

describe('review regression checks (buildVaultEventSource, ownerResolver, multi-vault convergence)', () => {
  it('forwards RPC latestLedger from buildVaultEventSource into scanRpcEventsPage and cursor advancement', async () => {
    const db = createRealMigratedDb()
    const store = createAgentIndexStore(db)
    await seedMembership(store, { agentAddress: AGENT_1, ownerAddress: OWNER_A })

    const fakeServer = {
      async getHealth() {
        return { oldestLedger: 900 }
      },
      async getLatestLedger() {
        return { sequence: 1020 }
      },
      async getEvents() {
        return {
          latestLedger: 1025,
          events: [
            makeGetEventsRecord({
              topicName: 'vault_deposit',
              valueScVal: depositScVal({
                holder: AGENT_1,
                amount: 10_0000000n,
                shares: 10_0000000n,
              }),
              ledger: 1010,
              txHash: TX_1,
            }),
          ],
        }
      },
    }

    const eventSource = await buildVaultEventSource(VAULT, fakeServer)
    const page = await eventSource.getEvents({ startLedger: 1000, endLedger: 1025, limit: 200 })
    expect(page.latestLedger).toBe(1025)
    expect(page.scannedThroughLedger).toBe(1025)

    // Verify cursor advances and records reportedLatestLedger = 1025 when ingested
    await ingestVaultPositionEventsPage({
      networkId: NETWORK,
      vaultAddress: VAULT,
      coverageStartLedger: 1000,
      store,
      eventSource: {
        ...eventSource,
        latestAvailableLedger: 1025,
      },
      finalizedLedger: 1023,
    })
    const [cursor] = await store.readVaultPnlCursors({ networkId: NETWORK })
    expect(cursor.reportedLatestLedger).toBe(1025)
    expect(cursor.indexedThroughLedger).toBe(1025)
  })

  it('continues to second router and falls back to scope_of when first router owner_of throws', async () => {
    const ROUTER_1 = ROUTER
    const ROUTER_2 = 'CCEWWRQVYKEIWTO7GTX2QVHQASC3GIQOZZTDMGTOHFQYKZIX5KJ6CYE5'

    // Case 1: first router throws RPC error, second router succeeds
    const calls1 = []
    const resolver1 = createPnlOwnerResolver({
      routerAddresses: [ROUTER_1, ROUTER_2],
      server: {},
      readContractImpl: async ({ contract, method }) => {
        calls1.push(`${contract}:${method}`)
        if (contract === ROUTER_1) throw new Error('RPC 502 on router 1')
        if (contract === ROUTER_2) return OWNER_A
        return null
      },
    })
    await expect(resolver1({ agentAddress: AGENT_1 })).resolves.toBe(OWNER_A)
    expect(calls1).toEqual([`${ROUTER_1}:owner_of`, `${ROUTER_2}:owner_of`])

    // Case 2: first router throws, second returns null -> falls back to agent scope_of
    const calls2 = []
    const resolver2 = createPnlOwnerResolver({
      routerAddresses: [ROUTER_1, ROUTER_2],
      server: {},
      readContractImpl: async ({ contract, method }) => {
        calls2.push(`${contract}:${method}`)
        if (contract === ROUTER_1) throw new Error('RPC timeout on router 1')
        if (contract === ROUTER_2) return null
        if (contract === AGENT_1 && method === 'scope_of') return { owner: OWNER_B }
        return null
      },
    })
    await expect(resolver2({ agentAddress: AGENT_1 })).resolves.toBe(OWNER_B)
    expect(calls2).toEqual([`${ROUTER_1}:owner_of`, `${ROUTER_2}:owner_of`, `${AGENT_1}:scope_of`])
  })

  it('converges eventIndex per (txHash, vaultAddress) across getTransaction and getEvents for multi-vault txs', async () => {
    const db = createRealMigratedDb()
    const store = createAgentIndexStore(db)
    await seedMembership(store, { agentAddress: AGENT_1, ownerAddress: OWNER_A })
    await seedMembership(store, { agentAddress: AGENT_2, ownerAddress: OWNER_A })

    // Single tx emitting 2 events on VAULT and 1 event on OTHER_VAULT
    const multiVaultTx = {
      status: 'SUCCESS',
      ledger: 3000,
      createdAt: 1784721600,
      txHash: TX_1,
      events: {
        contractEventsXdr: [
          [
            makeContractEventXdr({
              contractId: VAULT,
              topicName: 'vault_deposit',
              valueScVal: depositScVal({
                holder: AGENT_1,
                amount: 10_0000000n,
                shares: 10_0000000n,
              }),
            }),
            makeContractEventXdr({
              contractId: OTHER_VAULT,
              topicName: 'vault_deposit',
              valueScVal: depositScVal({
                holder: AGENT_2,
                amount: 20_0000000n,
                shares: 20_0000000n,
              }),
            }),
            makeContractEventXdr({
              contractId: VAULT,
              topicName: 'vault_deposit',
              valueScVal: depositScVal({
                holder: AGENT_2,
                amount: 30_0000000n,
                shares: 30_0000000n,
              }),
            }),
          ],
        ],
      },
    }

    const fromTx = extractVaultEventsFromTransaction({
      txResponse: multiVaultTx,
      allowedVaultAddresses: [VAULT, OTHER_VAULT],
      txHash: TX_1,
    })
    expect(fromTx.ok).toBe(true)
    const txVaultAIndices = fromTx.events
      .filter((e) => e.vaultAddress === VAULT)
      .map((e) => e.eventIndex)
    const txVaultBIndices = fromTx.events
      .filter((e) => e.vaultAddress === OTHER_VAULT)
      .map((e) => e.eventIndex)
    expect(txVaultAIndices).toEqual([0, 1])
    expect(txVaultBIndices).toEqual([0])

    // Now run ingestVaultPositionEventsPage for VAULT and OTHER_VAULT separately via getEvents
    const makeSource = (events) => ({
      providerId: 'soroban-rpc',
      endpointClass: 'live',
      oldestAvailableLedger: 2900,
      latestAvailableLedger: 3010,
      async getEvents() {
        return { events, cursor: null, scannedThroughLedger: 3010, latestLedger: 3010 }
      },
    })

    await ingestVaultPositionEventsPage({
      networkId: NETWORK,
      vaultAddress: VAULT,
      coverageStartLedger: 2950,
      store,
      finalizedLedger: 3008,
      eventSource: makeSource([
        makeGetEventsRecord({
          contractId: VAULT,
          topicName: 'vault_deposit',
          valueScVal: depositScVal({ holder: AGENT_1, amount: 10_0000000n, shares: 10_0000000n }),
          ledger: 3000,
          txHash: TX_1,
          id: '0000003000-0000000000',
        }),
        makeGetEventsRecord({
          contractId: VAULT,
          topicName: 'vault_deposit',
          valueScVal: depositScVal({ holder: AGENT_2, amount: 30_0000000n, shares: 30_0000000n }),
          ledger: 3000,
          txHash: TX_1,
          id: '0000003000-0000000002',
        }),
      ]),
    })

    const storedA = await store.readOwnerVaultPositionEvents({ networkId: NETWORK, owner: OWNER_A })
    expect(storedA.map((e) => e.eventIndex)).toEqual(txVaultAIndices)
  })
})
