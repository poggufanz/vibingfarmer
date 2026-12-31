import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { it, expect, vi } from 'vitest'
import { createLiveEngine } from '../../../runner/src/liveEngine.mjs'
import { DEFAULT_PLAYBOOK as playbook } from '../../src/strategy/playbookDefaults.js'
import { compilePlaybook } from '../../src/strategy/playbookCompiler.js'
import { ingestLive } from './liveIngest.js'

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')
const schema = readFileSync('migrations/0016_harness_live_grants.sql', 'utf8')
const digest = (await compilePlaybook(playbook)).digest
const permission = 'a'.repeat(64)
const observation = {
  utilizationBps: 5000,
  oracleDivergenceBps: 20,
  evidenceAgeSeconds: 30,
  ppsChangeBps: 5,
  poolLiquidityUnits: 500000000,
  rpcAvailable: true,
  evidenceAvailable: true,
  news: { status: 'known', severity: 'none', riskType: 'none', turbulence: 'calm', signals: [] },
}
function database(mode) {
  const sql = new DatabaseSync(':memory:')
  sql.exec(schema)
  sql.exec(`INSERT INTO harness_signer_sets VALUES('s','Gtest','${digest}','${mode}','${permission}','${'c'.repeat(64)}','issued','t','t');
 INSERT INTO harness_grants VALUES('${permission}','Gtest','${digest}','${mode}','s','router','guard','vault','token','agent','guardian','1000000','100000',300,'${digest}','active',0,'t','t');`)
  const db = {
    prepare: (query) => ({
      bind: (...args) => ({
        first: () => sql.prepare(query).get(...args),
        run: () => sql.prepare(query).run(...args),
      }),
    }),
    batch: (statements) => {
      sql.exec('BEGIN')
      try {
        for (const statement of statements) statement.run()
        sql.exec('COMMIT')
      } catch (error) {
        sql.exec('ROLLBACK')
        throw error
      }
    },
  }
  return { sql, send: async (rows) => (await ingestLive(db, rows)).status }
}
async function journal(scenario) {
  const db = new DatabaseSync(':memory:')
  const exit = scenario.startsWith('exit')
  const mode = scenario === 'quota' ? 'with-model' : 'rules-only'
  const grant = {
    owner: 'Gtest',
    permission_id: permission,
    mode,
    playbook_digest: digest,
    playbook,
    status: 'active',
    mandate_ceiling_units: '1000000',
    initial_per_execution_max_units: '100000',
  }
  let ledger = 100
  const chain = {
    ledger: async () => ledger,
    snapshot: async () => ({
      history: {},
      remaining_in_level: 100000n,
      remaining_in_mandate: 1000000n,
      harness: { max_tranche: 100000n, min_tranche: 1n },
    }),
    balance: async () => 100n,
    revalidate: async () => ({ safe: true, amount: 100n }),
    prepare: async (_, r) => {
      if (scenario.endsWith('prepare')) throw Error('prepare')
      return { hash: (r.leg === 1 ? 'e' : r.attempts ? 'f' : 'b').repeat(64) }
    },
    submit: vi.fn(async (p) => ({ hash: (p.hash.startsWith('b') ? 'c' : 'd').repeat(64) })),
    confirm: vi.fn().mockResolvedValue('SUCCESS').mockResolvedValueOnce('UNKNOWN'),
    stepUsed: async () => ({ used: false, ledger }),
  }
  const propose = vi.fn(async () => ({ action: 'act', costTokens: 11 }))
  const start = (afterTransition) =>
    createLiveEngine({
      db,
      chain,
      quota: 10,
      modelAdapter: { id: 'host', propose },
      afterTransition,
    })
  const run = (engine) =>
    engine.executeTick(
      grant,
      'tick',
      exit ? 'exit' : 'entry',
      exit ? { ...observation, utilizationBps: 9900 } : observation
    )
  try {
    if (scenario === 'quota') {
      await expect(
        run(
          start((r) => {
            if (r.status === 'PROPOSED') throw Error('crash')
          })
        )
      ).rejects.toThrow('crash')
    } else await run(start())
    ledger = 121
    if (scenario === 'retry-held') grant.status = 'paused'
    const result = await run(start())
    expect(await run(start())).toEqual(result)
    expect(chain.submit).toHaveBeenCalledTimes(
      scenario === 'exit-recover' || scenario === 'retry' ? 2 : scenario === 'retry-held' ? 1 : 0
    )
    if (scenario === 'quota') {
      expect(propose).toHaveBeenCalledOnce()
      expect(result).toMatchObject({ reason_code: 'quota_exhausted', cost_tokens: 11 })
    } else if (scenario.endsWith('prepare') || scenario === 'retry-held') {
      expect(result).toMatchObject({
        status: 'HELD',
        action: exit ? 'exit_all' : 'act',
        reason_code: scenario === 'retry-held' ? 'permission_paused' : 'prepare_failed',
      })
      expect(BigInt(result.amount_units)).toBeGreaterThan(0n)
    } else expect(result.status).toBe('COMMITTED')
    const rows = []
    await start().flush(async (batch) => {
      rows.push(...batch)
      return true
    })
    expect(rows.length).toBe(result.seq + 1)
    return rows
  } finally {
    db.close()
  }
}
it.each(['entry-prepare', 'exit-prepare', 'retry-held', 'retry', 'exit-recover', 'quota'])(
  'journal %s preserves reservations and replay across every split',
  async (scenario) => {
    const rows = await journal(scenario)
    for (let split = 0; split <= rows.length; split++) {
      const { sql, send } = database(rows[0].mode)
      try {
        for (const batch of [rows.slice(0, split), rows.slice(split), rows])
          if (batch.length) expect(await send(batch), 'split ' + split).toBe(200)
        expect(sql.prepare('SELECT COUNT(*) n FROM harness_live_run_events').get().n).toBe(
          rows.length
        )
        const { status, amount_units, action, cost_tokens } = rows.at(-1)
        expect(sql.prepare('SELECT * FROM harness_live_runs').get()).toMatchObject({
          status,
          amount_units,
          action,
          cost_tokens,
        })
      } finally {
        sql.close()
      }
    }
  }
)
it('journal rejects forged first events and mismatched decisions, legs and receipts before and after a split', async () => {
  const rows = await journal('exit-recover')
  const fake = '9'.repeat(64)
  const mutations = [
    ...[
      { tx_hash: fake },
      { inner_hash: fake },
      { tx_max_ledger: 1 },
      { attempts: 0 },
      { leg: 0 },
      { leg_attempts: 0 },
      { leg_status: 'COMMITTED' },
      { decision_digest: fake },
      { status: 'SUBMITTED' },
      { action: 'exit_all' },
      { cost_tokens: 1 },
    ].map((p) => [0, p]),
    [1, { action: 'act' }],
    [1, { decision_digest: fake }],
    [2, { amount_units: '500' }],
    [3, { inner_hash: fake }],
    [3, { attempts: 2 }],
    [4, { tick_kind: 'entry' }],
    [4, { decision_digest: fake }],
    [5, { tx_hash: fake }],
    [5, { inner_hash: fake }],
    [5, { tx_max_ledger: 150 }],
    [6, { leg: 0 }],
    [7, { tx_max_ledger: 200 }],
    [7, { leg_attempts: 0 }],
    [8, { attempts: 3 }],
    [8, { inner_hash: fake }],
    [8, { tx_hash: rows[5].tx_hash }],
  ]
  expect(rows[5]).toMatchObject({
    status: 'RESERVED',
    leg_status: 'COMMITTED',
    tx_hash: 'c'.repeat(64),
  })
  for (const [index, patch] of mutations) {
    const { sql, send } = database(rows[0].mode)
    try {
      const prefix = rows.slice(0, index)
      const bad = { ...rows[index], ...patch }
      const label = index + JSON.stringify(patch)
      expect(await send([...prefix, bad]), label).toBe(409)
      expect(sql.prepare('SELECT COUNT(*) n FROM harness_live_run_events').get().n).toBe(0)
      if (prefix.length) expect(await send(prefix)).toBe(200)
      expect(await send([bad]), label).toBe(409)
      expect(await send([rows[index]])).toBe(200)
      expect(await send([bad]), label).toBe(409)
    } finally {
      sql.close()
    }
  }
})
it('journal only clears an entry receipt for a new post-expiry lease', async () => {
  const rows = await journal('retry')
  const index = rows.findIndex(
    (row, i) => row.status === 'RESERVED' && rows[i - 1].status === 'UNKNOWN'
  )
  const lease = rows[index],
    prior = rows[index - 1]
  expect(lease).toMatchObject({ tx_hash: null, tx_max_ledger: 141, attempts: 1 })
  const { sql, send } = database(rows[0].mode)
  try {
    expect(await send(rows.slice(0, index))).toBe(200)
    for (const patch of [
      { tx_hash: prior.tx_hash },
      { tx_max_ledger: 140 },
      { inner_hash: '0'.repeat(64) },
      { decision_digest: '0'.repeat(64) },
      { action: 'hold' },
      { leg_status: 'COMMITTED' },
      { amount_units: '0' },
    ]) {
      expect(await send([{ ...lease, ...patch }])).toBe(409)
    }
    expect(await send([lease])).toBe(200)
    const attempt = rows[index + 1]
    expect(
      await send([{ ...attempt, inner_hash: prior.inner_hash, tx_hash: prior.inner_hash }])
    ).toBe(409)
    expect(await send(rows)).toBe(200)
    expect(await send(rows)).toBe(200)
  } finally {
    sql.close()
  }
})
