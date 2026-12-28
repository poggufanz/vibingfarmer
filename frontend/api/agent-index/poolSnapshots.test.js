import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import {
  createPoolSnapshotStore,
  handlePoolSnapshot,
  validatePoolSnapshot,
} from './poolSnapshots.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const MIGRATION = join(__dirname, '..', '..', 'migrations', '0013_pool_snapshots.sql')
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')

function sqliteD1(sqlite) {
  function bound(sql, args) {
    return {
      run() {
        const info = sqlite.prepare(sql).run(...args)
        return { success: true, meta: { changes: info.changes, last_row_id: info.lastInsertRowid } }
      },
      first() {
        return sqlite.prepare(sql).get(...args) || null
      },
      all() {
        return { success: true, results: sqlite.prepare(sql).all(...args) }
      },
    }
  }
  return {
    prepare(sql) {
      return { bind: (...args) => bound(sql, args) }
    },
    _raw: sqlite,
  }
}

function freshDb({ migrate = true } = {}) {
  const sqlite = new DatabaseSync(':memory:')
  if (migrate) sqlite.exec(readFileSync(MIGRATION, 'utf8'))
  return { sqlite, db: sqliteD1(sqlite) }
}

const BODY = {
  networkId: 'stellar-testnet',
  poolAddress: 'CPOOL',
  vaultAddress: 'CVAULT',
  scheduledAt: '2026-01-01T00:00:00.000Z',
  observedAt: '2026-01-01T00:00:04.000Z',
  source: 'keeper-cron',
  utilizationBps: 9440,
  utilizationReason: null,
  freeBalanceUnits: '123456789012345678901234567890',
  freeBalanceDecimals: 7,
  freeBalanceReason: null,
  ppsUnits: '10123456',
  ppsDecimals: 7,
  ppsReason: null,
  ledgerSeq: 12345,
  ledgerReason: null,
}

const CONTEXT = {
  knownPools: ['CPOOL'],
  knownVaults: ['CVAULT'],
  configuredNetworkId: 'stellar-testnet',
}

function responseRecorder() {
  const res = {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v
    },
    end(chunk) {
      this.body += chunk || ''
    },
  }
  return res
}

describe('validatePoolSnapshot', () => {
  it('accepts exact raw integer strings, decimals, UTC times and null reasons', () => {
    const ok = validatePoolSnapshot(BODY, CONTEXT)
    expect(ok.ok).toBe(true)
    expect(ok.value).toMatchObject({
      freeBalanceUnits: '123456789012345678901234567890',
      freeBalanceDecimals: 7,
      ppsUnits: '10123456',
      ppsDecimals: 7,
    })
    const nulls = validatePoolSnapshot(
      {
        ...BODY,
        utilizationBps: null,
        utilizationReason: 'utilization-unavailable',
        freeBalanceUnits: null,
        freeBalanceReason: 'free-balance-unavailable',
        ppsUnits: null,
        ppsReason: 'pps-unavailable',
        ledgerSeq: null,
        ledgerReason: 'ledger-unavailable',
      },
      CONTEXT
    )
    expect(nulls.ok).toBe(true)
    const leap = validatePoolSnapshot(
      {
        ...BODY,
        scheduledAt: '2024-02-29T00:00:00.000Z',
        observedAt: '2024-02-29T00:00:05.000Z',
      },
      CONTEXT
    )
    expect(leap.ok).toBe(true)
    expect(validatePoolSnapshot(BODY, { ...CONTEXT, configuredNetworkId: null }).ok).toBe(false)
  })

  it('rejects unknown fields, unknown pool/vault, wrong network, bad times and invalid/null-without-reason', () => {
    const cases = [
      [{ ...BODY, extra: 1 }, /Unknown/],
      [{ ...BODY, poolAddress: 'OTHER' }, /Unknown pool/],
      [{ ...BODY, vaultAddress: 'OTHER' }, /Unknown vault/],
      [{ ...BODY, networkId: 'stellar-mainnet' }, /Network/],
      [{ ...BODY, scheduledAt: 'yesterday' }, /time/],
      [{ ...BODY, scheduledAt: '2026-02-30T00:00:00.000Z' }, /time/],
      [{ ...BODY, scheduledAt: '2026-02-29T00:00:00.000Z' }, /time/],
      [{ ...BODY, scheduledAt: '2026-13-01T00:00:00.000Z' }, /time/],
      [{ ...BODY, observedAt: '2026-01-01T24:00:00.000Z' }, /time/],
      [{ ...BODY, observedAt: '2025-12-31T23:59:59.000Z' }, /precedes/],
      [{ ...BODY, utilizationBps: 10001 }, /utilization/],
      [{ ...BODY, utilizationBps: 1.5 }, /utilization/],
      [{ ...BODY, utilizationBps: null }, /reason/],
      [{ ...BODY, utilizationReason: 'extra-reason' }, /must be null/],
      [{ ...BODY, freeBalanceUnits: '-1' }, /freeBalance/],
      [{ ...BODY, freeBalanceUnits: null }, /reason/],
      [{ ...BODY, freeBalanceDecimals: -1 }, /decimals/i],
      [{ ...BODY, freeBalanceDecimals: 1.5 }, /decimals/i],
      [{ ...BODY, freeBalanceDecimals: 19 }, /decimals/i],
      [{ ...BODY, freeBalanceReason: 'extra-reason' }, /must be null/],
      [{ ...BODY, ppsUnits: '1e7' }, /pps/],
      [{ ...BODY, ppsUnits: null }, /reason/],
      [{ ...BODY, ppsDecimals: 19 }, /decimals/i],
      [{ ...BODY, ppsReason: 'extra-reason' }, /must be null/],
      [{ ...BODY, ledgerSeq: 0 }, /ledger/],
      [{ ...BODY, ledgerSeq: Number.MAX_SAFE_INTEGER + 1 }, /ledger/],
      [{ ...BODY, ledgerReason: 'extra-reason' }, /must be null/],
      [{ ...BODY, source: 'BAD SOURCE' }, /source/],
      [null, /body/],
    ]
    for (const [body, pattern] of cases) {
      const out = validatePoolSnapshot(body, CONTEXT)
      expect(out.ok, JSON.stringify(body)).toBe(false)
      expect(out.error).toMatch(pattern)
    }
  })
})

describe('handlePoolSnapshot with real SQLite migration', () => {
  it('requires the ingest secret and a store', async () => {
    const { db, sqlite } = freshDb()
    try {
      const store = createPoolSnapshotStore(db)
      expect(
        await handlePoolSnapshot({ body: BODY, secret: '', providedSecret: 'x', store })
      ).toMatchObject({ status: 503 })
      expect(
        await handlePoolSnapshot({ body: BODY, secret: 's', providedSecret: 'wrong', store })
      ).toMatchObject({ status: 401 })
      expect(
        await handlePoolSnapshot({
          body: BODY,
          secret: 's',
          providedSecret: 's',
          store: null,
          ...CONTEXT,
        })
      ).toMatchObject({ status: 503 })
      expect(
        await handlePoolSnapshot({
          body: BODY,
          secret: 's',
          providedSecret: 's',
          store,
          ...CONTEXT,
          configuredNetworkId: null,
        })
      ).toMatchObject({ status: 503 })
    } finally {
      sqlite.close()
    }
  })

  it('inserts once, ignores duplicates on the unique key, stores exact values, and stays append-only', async () => {
    const { db, sqlite } = freshDb()
    try {
      const store = createPoolSnapshotStore(db)
      const first = await handlePoolSnapshot({
        body: BODY,
        secret: 's',
        providedSecret: 's',
        store,
        ...CONTEXT,
        now: Date.parse('2026-01-01T00:00:05.000Z'),
      })
      expect(first).toMatchObject({
        status: 200,
        body: { ok: true, inserted: true, duplicate: false },
      })
      const second = await handlePoolSnapshot({
        body: { ...BODY, ppsUnits: '99999999' },
        secret: 's',
        providedSecret: 's',
        store,
        ...CONTEXT,
      })
      expect(second).toMatchObject({
        status: 200,
        body: { ok: true, inserted: false, duplicate: true },
      })
      const rows = sqlite.prepare('SELECT * FROM pool_snapshots').all()
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        network_id: 'stellar-testnet',
        pool_address: 'CPOOL',
        vault_address: 'CVAULT',
        scheduled_at: BODY.scheduledAt,
        observed_at: BODY.observedAt,
        source: 'keeper-cron',
        utilization_bps: 9440,
        utilization_reason: null,
        free_balance_units: '123456789012345678901234567890',
        free_balance_decimals: 7,
        free_balance_reason: null,
        pps_units: '10123456',
        pps_decimals: 7,
        pps_reason: null,
        ledger_seq: 12345,
        ledger_reason: null,
        created_at: '2026-01-01T00:00:05.000Z',
      })
      expect(() => sqlite.prepare("UPDATE pool_snapshots SET source='other'").run()).toThrow(
        /append-only/
      )
      expect(() => sqlite.prepare('DELETE FROM pool_snapshots').run()).toThrow(/append-only/)
    } finally {
      sqlite.close()
    }
  })

  it('fails safely when the migration/table is not present', async () => {
    const { db, sqlite } = freshDb({ migrate: false })
    try {
      const store = createPoolSnapshotStore(db)
      const out = await handlePoolSnapshot({
        body: BODY,
        secret: 's',
        providedSecret: 's',
        store,
        ...CONTEXT,
      })
      expect(out).toMatchObject({ status: 503 })
    } finally {
      sqlite.close()
    }
  })

  it('routes POST /api/agent-index?action=pool-snapshot through the Pages handler and D1 binding', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'vf-pool-snapshot-'))
    const sqlite = new DatabaseSync(join(directory, 'db.sqlite'))
    try {
      sqlite.exec(readFileSync(MIGRATION, 'utf8'))
      const db = sqliteD1(sqlite)
      const { default: agentIndexRoute } = await import('../agent-index.js')
      const env = {
        VF_DB: db,
        AGENT_INDEX_INGEST_SECRET: 'route-secret',
        SOROBAN_VAULT_ADDRESS: 'CVAULT',
        SOROBAN_POOL_ADDRESSES: 'CPOOL',
        STELLAR_NETWORK_PASSPHRASE: 'Test SDF Network ; September 2015',
        STELLAR_NETWORK_ID: 'stellar-testnet',
      }
      const rateLimitImpl = vi.fn(async () => true)
      const res = responseRecorder()
      await agentIndexRoute(
        {
          method: 'POST',
          url: 'https://app.example/api/agent-index?action=pool-snapshot',
          headers: { authorization: 'Bearer route-secret' },
          body: BODY,
          env,
        },
        res,
        { rateLimitImpl }
      )
      expect(res.statusCode).toBe(200)
      expect(rateLimitImpl).toHaveBeenCalledTimes(1)
      expect(rateLimitImpl.mock.calls[0][2]).toMatchObject({
        bucket: 'agent-index:POST pool-snapshot',
        max: 30,
      })
      expect(JSON.parse(res.body)).toMatchObject({ ok: true, inserted: true, duplicate: false })
      expect(sqlite.prepare('SELECT COUNT(*) count FROM pool_snapshots').get().count).toBe(1)

      const badRes = responseRecorder()
      await agentIndexRoute(
        {
          method: 'POST',
          url: 'https://app.example/api/agent-index?action=pool-snapshot',
          headers: { authorization: 'Bearer wrong' },
          body: BODY,
          env,
        },
        badRes,
        { rateLimitImpl: async () => true }
      )
      expect(badRes.statusCode).toBe(401)
    } finally {
      sqlite.close()
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('rate limits pool-snapshot before auth/DB work and returns 429 when denied', async () => {
    const { sqlite, db } = freshDb()
    try {
      const { default: agentIndexRoute } = await import('../agent-index.js')
      const env = {
        VF_DB: db,
        AGENT_INDEX_INGEST_SECRET: 'route-secret',
        SOROBAN_VAULT_ADDRESS: 'CVAULT',
        SOROBAN_POOL_ADDRESSES: 'CPOOL',
        STELLAR_NETWORK_PASSPHRASE: 'Test SDF Network ; September 2015',
        STELLAR_NETWORK_ID: 'stellar-testnet',
      }
      const denied = responseRecorder()
      const deny = vi.fn(async (_req, res) => {
        res.statusCode = 429
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ error: 'Too many requests' }))
        return false
      })
      await agentIndexRoute(
        {
          method: 'POST',
          url: 'https://app.example/api/agent-index?action=pool-snapshot',
          headers: { authorization: 'Bearer wrong' },
          body: BODY,
          env,
        },
        denied,
        { rateLimitImpl: deny }
      )
      expect(deny).toHaveBeenCalledTimes(1)
      expect(denied.statusCode).toBe(429)
      expect(sqlite.prepare('SELECT COUNT(*) c FROM pool_snapshots').get().c).toBe(0)
    } finally {
      sqlite.close()
    }
  })
})
