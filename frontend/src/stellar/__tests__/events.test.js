import http from 'node:http'
import { afterAll, beforeAll, describe, it, expect, vi } from 'vitest'
import { nativeToScVal, Keypair, rpc } from '@stellar/stellar-sdk'
import {
  decodeEvent,
  eventToGraphDelta,
  pollEvents,
  discoverAgentsFromVault,
  queryAgentsByOwner,
} from '../events.js'

// Build a fake getEvents record the way the RPC returns one: topics[] + value as ScVals.
function fakeRecord({ type, fields, contractId, pagingToken, ledger }) {
  return {
    type: 'contract',
    contractId,
    ledger,
    pagingToken,
    topic: [nativeToScVal(type, { type: 'symbol' })],
    value: nativeToScVal(fields), // a map ScVal of the event body
    txHash: 'TX' + pagingToken,
  }
}

const VAULT = 'CCDXZ6BUA7TPR3EXQWJWUD7EYR6OUMJRYIKYXPE53HRJOJFY5CXEHTN5'
const agent = Keypair.random().publicKey()

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function waitUntil(predicate) {
  for (let attempts = 0; attempts < 100; attempts += 1) {
    if (predicate()) return
    await Promise.resolve()
  }
  throw new Error('condition was not reached')
}

function pagedServer(records, calls = [], latestLedger = 100) {
  return {
    getLatestLedger: vi.fn(async () => ({ sequence: latestLedger })),
    getEvents: vi.fn(async (req) => {
      calls.push(req)
      if ('startLedger' in req && 'cursor' in req) {
        throw new Error('startLedger and cursor cannot be sent together')
      }
      const offset = req.cursor ? Number(req.cursor) : 0
      const limit = req.limit ?? records.length
      const events = records.slice(offset, offset + limit)
      const next = offset + limit
      return {
        events,
        ...(next < records.length ? { cursor: String(next) } : {}),
        latestLedger,
      }
    }),
  }
}

function endlessServer(limit = 2) {
  return {
    getEvents: vi.fn(async (req) => {
      if ('startLedger' in req && 'cursor' in req) {
        throw new Error('startLedger and cursor cannot be sent together')
      }
      const offset = req.cursor ? Number(req.cursor) : 0
      const next = offset + (req.limit ?? limit)
      return { events: [], cursor: String(next), latestLedger: 100 }
    }),
  }
}

describe('event indexer', () => {
  it('decodes a vault_deposit record into a typed event', () => {
    const rec = fakeRecord({
      type: 'vault_deposit',
      fields: { holder: agent, amount: 100_0000000n, shares: 100_0000000n },
      contractId: VAULT,
      pagingToken: '0001',
      ledger: 42,
    })
    const e = decodeEvent(rec)
    expect(e.type).toBe('vault_deposit')
    expect(e.contract).toBe(VAULT)
    expect(e.ledger).toBe(42)
    expect(e.cursor).toBe('0001')
    expect(e.data.amount).toBe(100_0000000n)
  })

  it('maps a vault_deposit to a graph delta edge agent→vault', () => {
    const e = decodeEvent(
      fakeRecord({
        type: 'vault_deposit',
        fields: { holder: agent, amount: 5n, shares: 5n },
        contractId: VAULT,
        pagingToken: '0002',
        ledger: 43,
      })
    )
    const delta = eventToGraphDelta(e)
    expect(delta.edge).toEqual({ source: agent, target: VAULT, kind: 'deposit' })
  })

  it('maps a vault_redeem to a graph delta edge vault→holder', () => {
    const e = decodeEvent(
      fakeRecord({
        type: 'vault_redeem',
        fields: { holder: agent, shares: 5n, assets: 7n },
        contractId: VAULT,
        pagingToken: '0002b',
        ledger: 43,
      })
    )
    const delta = eventToGraphDelta(e)
    expect(delta.edge).toEqual({ source: VAULT, target: agent, kind: 'redeem' })
  })

  it('decodes a strategy_attested event', () => {
    const rec = fakeRecord({
      type: 'strategy_attested',
      fields: { attester: agent, strategy_hash: 'ab'.repeat(32), ledger: 99, label: 'venice' },
      contractId: 'CATTEST_PLACEHOLDER',
      pagingToken: '0099',
      ledger: 99,
    })
    const e = decodeEvent(rec)
    expect(e.type).toBe('strategy_attested')
    expect(e.data.label).toBe('venice')
  })

  it('pollEvents dedups already-seen cursors and returns only new decoded events', async () => {
    const recA = fakeRecord({
      type: 'vault_drip',
      fields: { amount: 1n },
      contractId: VAULT,
      pagingToken: '0010',
      ledger: 50,
    })
    const recB = fakeRecord({
      type: 'vault_claim',
      fields: { holder: agent, amount: 2n },
      contractId: VAULT,
      pagingToken: '0011',
      ledger: 51,
    })
    const fakeServer = {
      getLatestLedger: vi.fn(async () => ({ sequence: 60 })),
      getEvents: vi.fn(async () => ({ events: [recA, recB], latestLedger: 60 })),
    }
    const seen = new Set(['0010']) // recA already processed
    const out = await pollEvents({ server: fakeServer, startLedger: 40, seen })
    expect(out.events.map((e) => e.type)).toEqual(['vault_claim'])
    expect(out.seen.has('0011')).toBe(true)
  })

  it('pollEvents follows cursor pages with limit, never mixing startLedger and cursor', async () => {
    const records = ['0010', '0011', '0012'].map((pt, index) =>
      fakeRecord({
        type: 'vault_drip',
        fields: { amount: BigInt(index + 1) },
        contractId: VAULT,
        pagingToken: pt,
        ledger: 50 + index,
      })
    )
    const calls = []
    const server = pagedServer(records, calls, 70)

    const out = await pollEvents({ server, startLedger: 40, limit: 2 })

    expect(out.events.map((e) => e.cursor)).toEqual(['0010', '0011', '0012'])
    expect(out.complete).toBe(true)
    expect(calls).toHaveLength(2)
    expect(calls[0]).toMatchObject({ startLedger: 40, limit: 2 })
    expect(calls[0].cursor).toBeUndefined()
    expect(calls[1]).toMatchObject({ cursor: '2', limit: 2 })
    expect(calls[1].startLedger).toBeUndefined()
  })

  it('pollEvents reports an incomplete page-capped scan and resumes from its cursor', async () => {
    const records = ['0010', '0011', '0012'].map((pt, index) =>
      fakeRecord({
        type: 'vault_drip',
        fields: { amount: BigInt(index + 1) },
        contractId: VAULT,
        pagingToken: pt,
        ledger: 50 + index,
      })
    )
    const calls = []
    const server = pagedServer(records, calls, 70)

    const first = await pollEvents({ server, startLedger: 40, limit: 2, maxPages: 1 })
    expect(first.events.map((e) => e.cursor)).toEqual(['0010', '0011'])
    expect(first.complete).toBe(false)
    expect(first.cursor).toBe('2')

    const second = await pollEvents({
      server,
      startLedger: 40,
      cursor: first.cursor,
      seen: first.seen,
      limit: 2,
    })
    expect(second.events.map((e) => e.cursor)).toEqual(['0012'])
    expect(second.complete).toBe(true)
    expect(calls[1]).toMatchObject({ cursor: '2', limit: 2 })
    expect(calls[1].startLedger).toBeUndefined()
  })

  it('pollEvents keeps earlier page results but marks a failed continuation incomplete', async () => {
    const rec = fakeRecord({
      type: 'vault_drip',
      fields: { amount: 1n },
      contractId: VAULT,
      pagingToken: '0010',
      ledger: 50,
    })
    const server = {
      getEvents: vi
        .fn()
        .mockResolvedValueOnce({ events: [rec], cursor: 'C1', latestLedger: 60 })
        .mockRejectedValueOnce(new Error('page 2 unavailable')),
    }

    const out = await pollEvents({ server, startLedger: 40, limit: 2 })

    expect(out.events.map((e) => e.cursor)).toEqual(['0010'])
    expect(out.complete).toBe(false)
    expect(out.cursor).toBe('C1')
    expect(out.error?.message).toBe('page 2 unavailable')
  })

  it('pollEvents throws on a first-page failure and honors abort between pages', async () => {
    const firstPageFailure = {
      getEvents: vi.fn().mockRejectedValueOnce(new Error('rpc down')),
    }
    await expect(
      pollEvents({ server: firstPageFailure, startLedger: 40, limit: 2 })
    ).rejects.toThrow('rpc down')

    const pageOne = deferred()
    const controller = new AbortController()
    const server = {
      getEvents: vi.fn(async (req) => {
        if (!req.cursor) return pageOne.promise
        return { events: [], cursor: 'second-page', latestLedger: 60 }
      }),
    }
    const operation = pollEvents({
      server,
      startLedger: 40,
      signal: controller.signal,
      limit: 2,
    })
    await waitUntil(() => server.getEvents.mock.calls.length === 1)
    const reason = new Error('stopped')
    controller.abort(reason)
    await expect(operation).rejects.toBe(reason)
    expect(server.getEvents).toHaveBeenCalledTimes(1)
  })
})

describe('queryAgentsByOwner — cursor pagination honesty', () => {
  it('follows cursor pages and never mixes startLedger with cursor', async () => {
    const owner = Keypair.random().publicKey()
    const agents = [
      Keypair.random().publicKey(),
      Keypair.random().publicKey(),
      Keypair.random().publicKey(),
    ]
    const records = agents.map((candidate, index) =>
      fakeRecord({
        type: 'agent_authorized',
        fields: { owner, agent: candidate, vault: VAULT },
        contractId: VAULT,
        pagingToken: String(index + 1),
        ledger: 10 + index,
      })
    )
    const calls = []
    const server = pagedServer(records, calls, 100)

    const out = await queryAgentsByOwner(owner, { server, startLedger: 5, limit: 2 })

    expect(out).toEqual(agents)
    expect(calls).toHaveLength(2)
    expect(calls[0]).toMatchObject({ startLedger: 5, limit: 2 })
    expect(calls[0].cursor).toBeUndefined()
    expect(calls[1]).toMatchObject({ cursor: '2', limit: 2 })
    expect(calls[1].startLedger).toBeUndefined()
  })

  it('rejects instead of reporting a truncated list when the page bound is reached', async () => {
    const server = endlessServer()
    await expect(
      queryAgentsByOwner('GOWNER', {
        server,
        startLedger: 5,
        limit: 2,
        maxPages: 2,
      })
    ).rejects.toThrow(/incomplete/i)
    expect(server.getEvents).toHaveBeenCalledTimes(2)
  })

  it('rejects instead of reporting a partial list when a continuation page fails', async () => {
    const owner = 'GOWNER'
    const rec = fakeRecord({
      type: 'agent_authorized',
      fields: { owner, agent: agent, vault: VAULT },
      contractId: VAULT,
      pagingToken: '1',
      ledger: 10,
    })
    const server = {
      getEvents: vi
        .fn()
        .mockResolvedValueOnce({ events: [rec], cursor: 'C1', latestLedger: 50 })
        .mockRejectedValueOnce(new Error('continuation down')),
    }
    await expect(queryAgentsByOwner(owner, { server, startLedger: 5, limit: 2 })).rejects.toThrow(
      'continuation down'
    )
  })
})

describe('discoverAgentsFromVault — bounded, abortable holder verification', () => {
  let consoleLog
  beforeAll(() => {
    consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {})
  })
  afterAll(() => consoleLog.mockRestore())

  function vaultDepositRecords(count) {
    return Array.from({ length: count }, (_, index) =>
      fakeRecord({
        type: 'vault_deposit',
        fields: { holder: Keypair.random().publicKey(), amount: 1n, shares: 1n },
        contractId: VAULT,
        pagingToken: `vault-${index}`,
        ledger: 100 + index,
      })
    )
  }

  async function waitUntil(predicate) {
    for (let attempts = 0; attempts < 100; attempts += 1) {
      if (predicate()) return
      await Promise.resolve()
    }
    throw new Error('condition was not reached')
  }

  it('caps 501 individual scope RPCs at eight and keeps verified holders in event order', async () => {
    const records = vaultDepositRecords(501)
    // Derive holder addresses through the same public decoder used by production, not private XDR
    // representation details.
    const addresses = records.map((record) => decodeEvent(record).data.holder)
    let active = 0
    let peak = 0
    const readScope = async (address) => {
      active += 1
      peak = Math.max(peak, active)
      await Promise.resolve()
      active -= 1
      if (address === addresses[250]) throw new Error('scope unavailable')
      return { owner: 'GOWNER' }
    }
    const server = {
      getLatestLedger: vi.fn(async () => ({ sequence: 1_000 })),
      getEvents: vi.fn(async () => ({ events: records })),
    }

    const result = await discoverAgentsFromVault('GOWNER', { server, readScope })

    expect(peak).toBe(8)
    expect(result).toEqual(addresses.filter((_, index) => index !== 250))
  })

  it('propagates abort and does not start queued holder scope RPCs', async () => {
    const records = vaultDepositRecords(501)
    const controller = new AbortController()
    const gates = Array.from({ length: 8 }, () => {
      let resolve
      const promise = new Promise((res) => {
        resolve = res
      })
      return { promise, resolve }
    })
    const started = []
    const server = {
      getLatestLedger: vi.fn(async () => ({ sequence: 1_000 })),
      getEvents: vi.fn(async () => ({ events: records })),
    }
    const operation = discoverAgentsFromVault('GOWNER', {
      server,
      signal: controller.signal,
      readScope: async () => {
        const call = started.length
        started.push(call)
        if (call < gates.length) await gates[call].promise
        return { owner: 'GOWNER' }
      },
    })

    await waitUntil(() => started.length >= 8)
    const reason = new Error('owner switched')
    controller.abort(reason)
    for (const gate of gates) gate.resolve()

    await expect(operation).rejects.toBe(reason)
    expect(started).toHaveLength(8)
  })

  it('can return verified holder scopes so callers can skip a second scope_of read', async () => {
    const records = vaultDepositRecords(2)
    const addresses = records.map((record) => decodeEvent(record).data.holder)
    const scopes = {
      [addresses[0]]: { owner: 'GOWNER', target: 'CVAULT', expiry: 777 },
      [addresses[1]]: { owner: 'GSOMEONEELSE' },
    }
    const readScope = vi.fn(async (address) => scopes[address])
    const server = {
      getLatestLedger: vi.fn(async () => ({ sequence: 1_000 })),
      getEvents: vi.fn(async () => ({ events: records })),
    }

    const result = await discoverAgentsFromVault('GOWNER', {
      server,
      readScope,
      includeScopes: true,
    })

    expect(readScope).toHaveBeenCalledTimes(2)
    expect(result).toEqual([{ address: addresses[0], scope: scopes[addresses[0]] }])
  })

  it('only includeScopes returns verified scope details; legacy option aliases are ignored', async () => {
    const records = vaultDepositRecords(1)
    const [address] = records.map((record) => decodeEvent(record).data.holder)
    const scopeOf = { owner: 'GOWNER', target: 'CVAULT', expiry: 777 }
    const server = {
      getLatestLedger: vi.fn(async () => ({ sequence: 1_000 })),
      getEvents: vi.fn(async () => ({ events: records })),
    }
    const readScope = vi.fn(async () => scopeOf)
    await expect(
      discoverAgentsFromVault('GOWNER', { server, readScope, returnDetails: true })
    ).resolves.toEqual([address])
    await expect(
      discoverAgentsFromVault('GOWNER', { server, readScope, withScopes: true })
    ).resolves.toEqual([address])
    await expect(
      discoverAgentsFromVault('GOWNER', { server, readScope, includeScopes: true })
    ).resolves.toEqual([{ address, scope: scopeOf }])
  })

  it('paginates vault_deposit events through cursor pages with the request limit', async () => {
    const records = vaultDepositRecords(3)
    const addresses = records.map((record) => decodeEvent(record).data.holder)
    const calls = []
    const server = pagedServer(records, calls, 1_000)

    const result = await discoverAgentsFromVault('GOWNER', {
      server,
      startLedger: 100,
      limit: 2,
      readScope: async () => ({ owner: 'GOWNER' }),
    })

    expect(result).toEqual(addresses)
    expect(calls).toHaveLength(2)
    expect(calls[0]).toMatchObject({ startLedger: 100, limit: 2 })
    expect(calls[0].cursor).toBeUndefined()
    expect(calls[1]).toMatchObject({ cursor: '2', limit: 2 })
    expect(calls[1].startLedger).toBeUndefined()
  })

  it('rejects an incomplete vault scan at the page bound and on continuation failure', async () => {
    const readScope = vi.fn(async () => ({ owner: 'GOWNER' }))
    await expect(
      discoverAgentsFromVault('GOWNER', {
        server: endlessServer(),
        startLedger: 100,
        limit: 2,
        maxPages: 2,
        readScope,
      })
    ).rejects.toThrow(/incomplete/i)
    expect(readScope).not.toHaveBeenCalled()

    const rec = vaultDepositRecords(1)[0]
    const server = {
      getEvents: vi
        .fn()
        .mockResolvedValueOnce({ events: [rec], cursor: 'C1', latestLedger: 1_000 })
        .mockRejectedValueOnce(new Error('continuation down')),
    }
    await expect(
      discoverAgentsFromVault('GOWNER', { server, startLedger: 100, limit: 2, readScope })
    ).rejects.toThrow('continuation down')
    expect(readScope).not.toHaveBeenCalled()
  })

  it('aborts a pending page request without fetching the next page', async () => {
    const page = deferred()
    const controller = new AbortController()
    const server = {
      getEvents: vi.fn(async (req) => {
        if (!req.cursor) return page.promise
        return { events: [], cursor: 'next', latestLedger: 1_000 }
      }),
    }
    const operation = discoverAgentsFromVault('GOWNER', {
      server,
      startLedger: 100,
      limit: 2,
      signal: controller.signal,
      readScope: async () => ({ owner: 'GOWNER' }),
    })
    await waitUntil(() => server.getEvents.mock.calls.length === 1)
    const reason = new Error('stopped')
    controller.abort(reason)
    await expect(operation).rejects.toBe(reason)
    expect(server.getEvents).toHaveBeenCalledTimes(1)
  })
})

// Real testnet protocol 30 ledger (sequence 6443805) captured from getLatestLedger.
// metadataXdr is synthetic: a minimal v0 LedgerCloseMeta with a neutral StellarValue ext,
// present only because the SDK response parser unconditionally decodes metadataXdr (the
// real 577KB metadataXdr is deliberately not copied here). headerXdr is the real header
// whose StellarValue ext member 3 (stellarValueSignedMs) 16.0.1 cannot decode.
const PROTOCOL_30_LEDGER = {
  id: '6127115b319b7afd1b0a84a1d1425159cf40030e2d113ce7b6e8e15039655f97',
  protocolVersion: 30,
  sequence: 6443805,
  closeTime: '1798242684',
  headerXdr:
    'AAAAHrI3Isf921gN08a+t/F4hQCg0Jzm2bZMmk/SDxe/22M5Jbc09WnTDxE8PflY96nYox7SbTuOMNRcKHJid8pj1fEAAAAAay8BfAAAAAAAAAADAAABoq+d0BcAAAAAqCTNGLyddQZNKZpbW6ykO8OqLzJpOBU9jC+btctt8DMAAABApXNDCQuU3Tuo2HsU3Ax3sg1++gBr2pyaqSfX5R6SECo6J9Zgl0i43ONszERSbmFzZuGaVfPc95fNxdCH08LcAgxx8fcIqLnjJmwd2Va1Y8jWG1bM19BC2zil5qSq610w8QlFC5CD82pCV+CDSptJcwIWk0jmrzx/OcLIwsyQE/sAYlMdDeC2s6dkAAAAAHSBRn0PiAAAAAAAAAAAABZCPAAAAGQATEtAAAAAyO+dQiOuOkIeQuKZI8EIw/KL44iJpsToNoVV2eup6n1XMph4YT2vmt94WYqZClGcuw4GOEFOYgmzMKPN6vdeBXob/S4Ol5iUjZkLLzDbNJt2ZEvTRY4q1wKSSGRm3LkiudagLr30gwHyZqrZeJzjR4hxJnYj1fqpC48clitFun9VAAAAAA==',
  metadataXdr:
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHrI3Isf921gN08a+t/F4hQCg0Jzm2bZMmk/SDxe/22M5Jbc09WnTDxE8PflY96nYox7SbTuOMNRcKHJid8pj1fEAAAAAay8BfAAAAAAAAAAADHHx9wioueMmbB3ZVrVjyNYbVszX0ELbOKXmpKrrXTDxCUULkIPzakJX4INKm0lzAhaTSOavPH85wsjCzJAT+wBiUx0N4Lazp2QAAAAAdIFGfQ+IAAAAAAAAAAAAFkI8AAAAZABMS0AAAADI751CI646Qh5C4pkjwQjD8ovjiImmxOg2hVXZ66nqfVcymHhhPa+a33hZipkKUZy7DgY4QU5iCbMwo83q914Fehv9Lg6XmJSNmQsvMNs0m3ZkS9NFjirXApJIZGbcuSK51qAuvfSDAfJmqtl4nONHiHEmdiPV+qkLjxyWK0W6f1UAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==',
}

describe('rpc.Server.getLatestLedger protocol 30', () => {
  it('decodes the protocol 30 headerXdr and returns sequence and closeTime', async () => {
    let seenMethod
    const httpServer = http.createServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => {
        body += chunk
      })
      req.on('end', () => {
        seenMethod = JSON.parse(body).method
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: PROTOCOL_30_LEDGER }))
      })
    })
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
    const { port } = httpServer.address()
    try {
      const server = new rpc.Server(`http://127.0.0.1:${port}`, { allowHttp: true })
      const latest = await server.getLatestLedger()
      expect(seenMethod).toBe('getLatestLedger')
      expect(latest.sequence).toBe(6443805)
      expect(latest.closeTime).toBe('1798242684')
      expect(latest.protocolVersion).toBe(30)
      expect(latest.headerXdr.ledgerVersion()).toBe(30)
    } finally {
      httpServer.closeAllConnections()
      await new Promise((resolve) => httpServer.close(resolve))
    }
  })
})
