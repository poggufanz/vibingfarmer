import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const VAULT = 'CDWHNHIHOGBPXAK23NCU37BCXRRHCNNCEG6IPE4Q7FXBYLTJ7UYYKM77'
const RELAYER_SOURCE = 'GBVJ34MT4GDKZJGILI6DRYGD75ZNUBJGGZIDUV7IPFNVVDWGE5GBLV3X'
const OUTER_HASH = 'ab'.repeat(32)

const sdk = vi.hoisted(() => ({
  state: {},
}))

vi.mock('@stellar/stellar-sdk', () => {
  class FakeFeeBump {}
  return {
    StrKey: {
      isValidContract: () => true,
      isValidEd25519PublicKey: (value) =>
        typeof value === 'string' && /^G[A-Z2-7]{55}$/.test(value),
      encodeEd25519PublicKey: () => RELAYER_SOURCE,
      decodeEd25519PublicKey: () => Buffer.alloc(32),
    },
    TransactionBuilder: {
      fromXDR: (...args) => sdk.state.fromXDR(...args),
      buildFeeBumpTransaction: (...args) => sdk.state.buildFeeBumpTransaction(...args),
    },
    FeeBumpTransaction: FakeFeeBump,
    Keypair: { fromSecret: () => ({ publicKey: () => RELAYER_SOURCE }) },
    Address: { fromScAddress: (sc) => ({ toString: () => sc?.__sc ?? VAULT }) },
    scValToNative: (value) => value,
    rpc: {
      Server: class {
        simulateTransaction(...args) {
          return sdk.state.simulateTransaction(...args)
        }
        sendTransaction(...args) {
          return sdk.state.sendTransaction(...args)
        }
        getTransaction(...args) {
          return sdk.state.getTransaction(...args)
        }
      },
      Api: { isSimulationSuccess: (value) => Boolean(value && 'transactionData' in value) },
      Durability: { Persistent: 'persistent' },
    },
    xdr: { ScVal: { scvVec: () => null, scvSymbol: () => null } },
    Contract: class {},
    BASE_FEE: '100',
  }
})

import handler from './stellar-relay.js'
import {
  _clearSeen,
  STELLAR_RELAY_GLOBAL_BUCKET,
  STELLAR_RELAY_GLOBAL_KEY,
  STELLAR_RELAY_GLOBAL_MAX,
  STELLAR_RELAY_GLOBAL_WINDOW_MS,
  STELLAR_RELAY_PER_IP_BUCKET,
  STELLAR_RELAY_PER_IP_MAX,
} from './stellar-relay.js'

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')
const CROSS_MIGRATION = readFileSync(
  new URL('../migrations/0010_vf_cross_rate_limits.sql', import.meta.url),
  'utf8'
)

function makeInner(operation) {
  const invoke = operation || {
    type: 'invokeHostFunction',
    func: {
      switch: () => ({ name: 'hostFunctionTypeInvokeContract' }),
      invokeContract: () => ({
        contractAddress: () => ({ __sc: VAULT }),
        functionName: () => 'deposit',
        args: () => [],
      }),
    },
  }
  return {
    fee: '100000',
    source: RELAYER_SOURCE,
    operations: [invoke],
    hash: () => Buffer.from('aa'.repeat(32), 'hex'),
    sign: vi.fn(),
  }
}

const INVALID_OPERATION = { type: 'payment' }

function sponsorD1() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(CROSS_MIGRATION)
  return {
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
}

function response() {
  return {
    statusCode: 200,
    headers: {},
    body: '',
    setHeader(key, value) {
      this.headers[key] = value
    },
    end(body = '') {
      this.body = body
      return this
    },
  }
}

function rawNodeResponse() {
  return {
    statusCode: 200,
    headers: {},
    body: '',
    headersSent: false,
    writableEnded: false,
    setHeader(key, value) {
      if (this.headersSent || this.writableEnded) {
        const error = new Error('Cannot set headers after they are sent')
        error.code = 'ERR_HTTP_HEADERS_SENT'
        throw error
      }
      this.headers[String(key).toLowerCase()] = value
    },
    getHeader(key) {
      return this.headers[String(key).toLowerCase()]
    },
    end(body = '') {
      this.body = body
      this.headersSent = true
      this.writableEnded = true
      return this
    },
  }
}

function request(db, body, { ip = '198.51.100.41', rawBody = null } = {}) {
  const req = {
    method: 'POST',
    headers: { origin: 'https://relay.test', 'cf-connecting-ip': ip },
    env: {
      VF_DB: db,
      ALLOWED_ORIGIN: 'https://relay.test',
      NODE_ENV: 'test',
      STELLAR_RELAYER_SECRET: process.env.STELLAR_RELAYER_SECRET || '',
    },
  }
  if (rawBody !== null) {
    req.body = undefined
    req[Symbol.asyncIterator] = async function* () {
      yield Buffer.from(rawBody)
    }
  } else {
    req.body = body
  }
  return req
}

function globalRow(db) {
  return db.sqlite
    .prepare(
      'SELECT request_count FROM vf_cross_rate_limits WHERE route_bucket = ? AND client_ip = ?'
    )
    .get(STELLAR_RELAY_GLOBAL_BUCKET, STELLAR_RELAY_GLOBAL_KEY)
}

function seedGlobalCount(db, count, now = Date.now()) {
  const windowStart =
    Math.floor(now / STELLAR_RELAY_GLOBAL_WINDOW_MS) * STELLAR_RELAY_GLOBAL_WINDOW_MS
  db.sqlite
    .prepare(
      'INSERT INTO vf_cross_rate_limits (route_bucket, client_ip, window_start_ms, request_count, updated_at_ms) VALUES (?,?,?,?,?)'
    )
    .run(STELLAR_RELAY_GLOBAL_BUCKET, STELLAR_RELAY_GLOBAL_KEY, windowStart, count, now)
}

describe('stellar-relay handler global quota accounting', () => {
  const OLD_ENV = { ...process.env }

  beforeEach(() => {
    _clearSeen()
    process.env = { ...OLD_ENV, NODE_ENV: 'test', STELLAR_RELAYER_SECRET: 'SFAKE' }
    sdk.state.fromXDR = vi.fn(() => makeInner())
    sdk.state.buildFeeBumpTransaction = vi.fn(() => ({ sign: vi.fn() }))
    sdk.state.simulateTransaction = vi.fn(async () => ({
      transactionData: {},
      result: { retval: {} },
    }))
    sdk.state.sendTransaction = vi.fn(async () => ({ status: 'PENDING', hash: OUTER_HASH }))
    sdk.state.getTransaction = vi.fn(async () => ({ status: 'SUCCESS' }))
  })

  afterEach(() => {
    process.env = { ...OLD_ENV }
  })

  it('does not decrement the global quota for wallet, malformed body, or unknown action', async () => {
    const db = sponsorD1()

    const walletRes = response()
    await handler(request(db, { action: 'wallet' }, { ip: '198.51.100.42' }), walletRes)
    expect(walletRes.statusCode).toBe(200)
    expect(JSON.parse(walletRes.body)).toEqual({ address: RELAYER_SOURCE })
    expect(globalRow(db)).toBeUndefined()
    // per-IP limit still counts every request (wallet included)
    const ipRow = db.sqlite
      .prepare(
        'SELECT request_count FROM vf_cross_rate_limits WHERE route_bucket = ? AND client_ip = ?'
      )
      .get(STELLAR_RELAY_PER_IP_BUCKET, '198.51.100.42')
    expect(ipRow.request_count).toBe(1)

    const malformedRes = response()
    await handler(request(db, null, { rawBody: '{bad json', ip: '198.51.100.43' }), malformedRes)
    expect(malformedRes.statusCode).toBe(400)
    expect(globalRow(db)).toBeUndefined()

    const unknownRes = response()
    await handler(request(db, { action: 'nope' }, { ip: '198.51.100.44' }), unknownRes)
    expect(unknownRes.statusCode).toBe(400)
    expect(globalRow(db)).toBeUndefined()
    expect(sdk.state.sendTransaction).not.toHaveBeenCalled()
  })

  it('decrements the global quota only for an allowlisted transaction right before submit', async () => {
    const db = sponsorD1()
    const res = response()
    await handler(request(db, { action: 'submit', xdr: 'INNERXDR' }, { ip: '198.51.100.45' }), res)
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body)).toMatchObject({ hash: OUTER_HASH, status: 'SUCCESS' })
    expect(globalRow(db).request_count).toBe(1)
    expect(sdk.state.sendTransaction).toHaveBeenCalledTimes(1)
  })

  it('does not check or decrement global quota for a rejected transaction', async () => {
    const db = sponsorD1()
    seedGlobalCount(db, STELLAR_RELAY_GLOBAL_MAX)
    sdk.state.fromXDR = vi.fn(() => makeInner(INVALID_OPERATION))
    const res = response()
    await handler(request(db, { action: 'submit', xdr: 'BADXDR' }, { ip: '198.51.100.46' }), res)
    expect(res.statusCode).toBe(400)
    expect(JSON.parse(res.body)).toMatchObject({ code: 'VF_RELAY_REFUSED' })
    expect(globalRow(db).request_count).toBe(STELLAR_RELAY_GLOBAL_MAX)
    expect(sdk.state.sendTransaction).not.toHaveBeenCalled()
  })

  it('does not check or decrement global quota when enforcing simulation fails', async () => {
    const db = sponsorD1()
    sdk.state.simulateTransaction = vi.fn(async () => ({ error: 'simulation failed' }))
    const res = response()
    await handler(request(db, { action: 'submit', xdr: 'INNERXDR' }, { ip: '198.51.100.50' }), res)
    expect(res.statusCode).toBe(400)
    expect(JSON.parse(res.body)).toMatchObject({ code: 'VF_RELAY_REFUSED' })
    expect(sdk.state.simulateTransaction).toHaveBeenCalledOnce()
    expect(globalRow(db)).toBeUndefined()
    expect(sdk.state.sendTransaction).not.toHaveBeenCalled()
  })

  it('fails closed with 503 + Retry-After when the global quota is exhausted after a successful simulation, before sendTransaction', async () => {
    const db = sponsorD1()
    seedGlobalCount(db, STELLAR_RELAY_GLOBAL_MAX)
    const res = response()
    await handler(request(db, { action: 'submit', xdr: 'INNERXDR' }, { ip: '198.51.100.47' }), res)
    expect(sdk.state.simulateTransaction).toHaveBeenCalledOnce()
    expect(sdk.state.buildFeeBumpTransaction).not.toHaveBeenCalled()
    expect(res.statusCode).toBe(503)
    expect(Number(res.headers['Retry-After'])).toBeGreaterThanOrEqual(1)
    expect(JSON.parse(res.body)).toEqual({ error: 'Sponsor budget exhausted' })
    expect(sdk.state.sendTransaction).not.toHaveBeenCalled()
  })

  it('fails closed with 503 + Retry-After when D1 global quota is unavailable, before sendTransaction', async () => {
    const real = sponsorD1()
    const db = {
      prepare(sql) {
        const stmt = real.prepare(sql)
        return {
          bind(...params) {
            const bound = stmt.bind(...params)
            return {
              async first() {
                if (params[0] === STELLAR_RELAY_GLOBAL_BUCKET) throw new Error('D1 unavailable')
                return bound.first()
              },
              async run() {
                return bound.run()
              },
            }
          },
        }
      },
    }
    const res = response()
    await handler(request(db, { action: 'submit', xdr: 'INNERXDR' }, { ip: '198.51.100.48' }), res)
    expect(res.statusCode).toBe(503)
    expect(Number(res.headers['Retry-After'])).toBeGreaterThanOrEqual(1)
    expect(JSON.parse(res.body)).toEqual({ error: 'Sponsor limit unavailable' })
    expect(sdk.state.sendTransaction).not.toHaveBeenCalled()
  })

  it('still applies the per-IP limit to wallet requests (all requests)', async () => {
    const db = sponsorD1()
    const now = Date.now()
    const windowStart = Math.floor(now / 60_000) * 60_000
    db.sqlite
      .prepare(
        'INSERT INTO vf_cross_rate_limits (route_bucket, client_ip, window_start_ms, request_count, updated_at_ms) VALUES (?,?,?,?,?)'
      )
      .run(STELLAR_RELAY_PER_IP_BUCKET, '198.51.100.49', windowStart, STELLAR_RELAY_PER_IP_MAX, now)
    const res = response()
    await handler(request(db, { action: 'wallet' }, { ip: '198.51.100.49' }), res)
    expect(res.statusCode).toBe(429)
    expect(Number(res.headers['Retry-After'])).toBeGreaterThanOrEqual(1)
    expect(globalRow(db)).toBeUndefined()
  })
  it('adds Retry-After before ending a fail-closed 503 on a raw Node ServerResponse', async () => {
    const req = {
      method: 'POST',
      headers: { origin: 'https://relay.test', 'cf-connecting-ip': '198.51.100.60' },
      body: { action: 'wallet' },
      env: {
        ALLOWED_ORIGIN: 'https://relay.test',
        NODE_ENV: 'production',
        STELLAR_RELAYER_SECRET: 'SFAKE',
      },
    }
    const res = rawNodeResponse()
    await expect(handler(req, res)).resolves.toBeUndefined()
    expect(res.statusCode).toBe(503)
    expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(1)
  })
})
