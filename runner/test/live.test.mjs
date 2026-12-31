import { it, expect, vi } from 'vitest'
import { createRequire } from 'node:module'
import { createLiveEngine } from '../src/liveEngine.mjs'
import { DEFAULT_PLAYBOOK as playbook } from '../../frontend/src/strategy/playbookDefaults.js'
import { compilePlaybook } from '../../frontend/src/strategy/playbookCompiler.js'
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')
const g = {
  permission_id: 'a'.repeat(64),
  owner: 'Gtest',
  playbook,
  playbook_digest: (await compilePlaybook(playbook)).digest,
  mode: 'rules-only',
  status: 'active',
  mandate_ceiling_units: '1000000',
  initial_per_execution_max_units: '100000',
}
const obs = {
  utilizationBps: 5000,
  oracleDivergenceBps: 20,
  evidenceAgeSeconds: 30,
  ppsChangeBps: 5,
  poolLiquidityUnits: 500000000,
  rpcAvailable: true,
  evidenceAvailable: true,
  news: { status: 'known', severity: 'none', riskType: 'none', turbulence: 'calm', signals: [] },
}
function setup() {
  const db = new DatabaseSync(':memory:')
  const chain = {
    ledger: async () => 100,
    snapshot: async () => ({
      history: {},
      remaining_in_level: 100000n,
      remaining_in_mandate: 1000000n,
      harness: { max_tranche: 100000n, min_tranche: 1n },
    }),
    balance: async () => 100n,
    revalidate: async () => ({ safe: true, amount: 100n }),
    prepare: async (_, r) => ({ hash: 'b'.repeat(64), leg: r.leg ?? 0 }),
    submit: vi.fn(async () => {
      throw Error('lost')
    }),
    confirm: vi.fn(async () => 'SUCCESS'),
    stepUsed: vi.fn(async () => ({ used: true, ledger: 101 })),
  }
  const start = (opts) => createLiveEngine({ db, chain, ...opts })
  return { db, chain, start }
}
it.each(['OBSERVING', 'PROPOSED', 'VALIDATED', 'RESERVED', 'SUBMITTED', 'UNKNOWN'])(
  'recovers from %s',
  async (status) => {
    const { db, chain, start } = setup()
    const engine = start({
      afterTransition: (r) => {
        if (r.status === status) throw Error('crash')
      },
    })
    await expect(engine.executeTick(g, 'k', 'entry', obs)).rejects.toThrow('crash')
    await start().recoverIncompleteLiveRuns([g], async () => obs)
    const r = await start().executeTick(g, 'k', 'entry', obs)
    expect(r.status).toBe('COMMITTED')
    expect(chain.submit.mock.calls.length).toBeLessThanOrEqual(1)
    expect(db.prepare('SELECT count(*) n FROM live_runs').get().n).toBe(1)
    db.close()
  }
)
it('requires post-expiry proof before retry', async () => {
  const { db, chain, start } = setup()
  const tick = () => start().executeTick(g, 'k', 'entry', obs)
  expect((await tick()).status).toBe('UNKNOWN')
  for (const ledger of [99, 120, undefined]) {
    chain.stepUsed.mockResolvedValue({ used: false, ledger })
    expect((await tick()).status).toBe('UNKNOWN')
  }
  expect(chain.submit).toHaveBeenCalledTimes(1)
  chain.stepUsed.mockResolvedValue({ used: false, ledger: 121 })
  await start().executeTick({ ...g, status: 'paused' }, 'k', 'entry', obs)
  expect(db.prepare('SELECT status FROM live_runs').get().status).toBe('HELD')
  expect(chain.submit).toHaveBeenCalledTimes(1)
  db.close()
})
it.each(['paused', 'revoked'])('still exits when %s', async (status) => {
  const { db, chain, start } = setup()
  chain.submit.mockResolvedValue({})
  const modelAdapter = { propose: vi.fn() },
    grant = { ...g, status, mode: 'with-model' }
  const e = start({ quota: 0, modelAdapter })
  expect((await e.executeTick(grant, 'a', 'entry', obs)).reason_code).toBe('permission_' + status)
  expect((await e.executeTick(grant, 'b', 'exit', { ...obs, utilizationBps: 9900 })).status).toBe(
    'COMMITTED'
  )
  expect(chain.submit.mock.calls.map(([p]) => p.leg)).toEqual([0, 1])
  expect(modelAdapter.propose).not.toHaveBeenCalled()
  db.close()
})

it('releases a reservation on signing failure and accepts the following tick', async () => {
  const { db, chain, start } = setup()
  chain.prepare = vi.fn(chain.prepare).mockRejectedValueOnce(Error('signing'))
  const e = start()
  expect(await e.executeTick(g, 'first', 'entry', obs)).toMatchObject({
    status: 'HELD',
    reason_code: 'prepare_failed',
  })
  expect(chain.submit).not.toHaveBeenCalled()
  expect((await e.executeTick(g, 'next', 'entry', obs)).status).toBe('UNKNOWN')
  db.close()
})
it('only retries with post-expiry proof and current observations', async () => {
  const { db, chain, start } = setup()
  const e = start(),
    tick = () => e.executeTick(g, 'retry', 'entry', obs)
  expect((await tick()).status).toBe('UNKNOWN')
  chain.stepUsed
    .mockRejectedValueOnce(Error('offline'))
    .mockResolvedValue({ used: false, ledger: 121 })
  expect((await tick()).status).toBe('UNKNOWN')
  expect(chain.submit).toHaveBeenCalledTimes(1)
  chain.ledger = async () => 121
  chain.submit.mockResolvedValue({ hash: 'e'.repeat(64) })
  expect(await tick()).toMatchObject({ status: 'COMMITTED', tx_max_ledger: 141 })
  expect(chain.submit).toHaveBeenCalledTimes(2)
  db.close()
})
it.each([0n, 99n, 101n])(
  'does not transfer a stale reservation after balance becomes %s',
  async (balance) => {
    const { db, chain, start } = setup()
    chain.submit.mockResolvedValue({})
    const raw = { ...obs, utilizationBps: 9900 }
    await expect(
      start({
        afterTransition: (r) => {
          if (r.leg === 1 && r.leg_status === 'RESERVED') throw Error('restart')
        },
      }).executeTick(g, 'exit', 'exit', raw)
    ).rejects.toThrow('restart')
    chain.revalidate = vi.fn(async () => ({ safe: balance > 0n, amount: balance }))
    const result = await start().executeTick(g, 'exit', 'exit', raw)
    expect(result.status).toBe('HELD')
    expect(chain.revalidate).toHaveBeenCalledOnce()
    expect(chain.submit).toHaveBeenCalledTimes(1)
    db.close()
  }
)
it('keeps lost redeem and transfer pending until each has a receipt', async () => {
  const { db, chain, start } = setup()
  const run = () => start().executeTick(g, 'exit', 'exit', { ...obs, utilizationBps: 9900 })
  chain.confirm.mockResolvedValue('UNKNOWN')
  expect((await run()).status).toBe('UNKNOWN')
  expect((await run()).status).toBe('UNKNOWN')
  expect(chain.submit).toHaveBeenCalledTimes(1)
  chain.confirm.mockResolvedValue('SUCCESS')
  expect((await run()).status).toBe('UNKNOWN')
  expect((await run()).status).toBe('COMMITTED')
  expect(chain.submit.mock.calls.map(([p]) => p.leg)).toEqual([0, 1])
  db.close()
})

it.each(['paused', 'revoked'])(
  'recovers sweep twice independently of router %s',
  async (status) => {
    const { db, chain, start } = setup()
    chain.submit.mockResolvedValue({})
    const raw = { ...obs, utilizationBps: 9900 }
    const grant = { ...g, status, configuredGuard: 'changed' }
    const crash = start({
      afterTransition: (r) => {
        if (r.leg_status === 'RESERVED') throw Error('restart')
      },
    })
    await expect(crash.executeTick(grant, 'exit', 'exit', raw)).rejects.toThrow('restart')
    chain.revalidate = vi.fn(async () => ({ safe: true, amount: 100n }))
    chain.balance = async () => 150n
    const result = await start().executeTick(grant, 'exit', 'exit', raw)
    expect(result.status).toBe('HELD')
    expect(JSON.parse(result.kernel_decision_json).remaining_balance).toBe('150')
    await start().recoverIncompleteLiveRuns([grant], async () => raw)
    expect(chain.submit).toHaveBeenCalledTimes(1)
    db.close()
  }
)
it('blocks entry on a guard change, and both actions after agent revocation', async () => {
  const { db, chain, start } = setup()
  const e = start()
  expect(
    (
      await e.executeTick(
        { ...g, configuredGuard: 'new', guard_address: 'old' },
        'first',
        'entry',
        obs
      )
    ).reason_code
  ).toBe('guard_binding_mismatch')
  chain.scope = async () => ({ revoked: true })
  for (const kind of ['entry', 'exit'])
    expect((await e.executeTick(g, kind, kind, { ...obs, utilizationBps: 9900 })).reason_code).toBe(
      'agent_revoked'
    )
  expect(chain.submit).not.toHaveBeenCalled()
  db.close()
})

it.each(['PENDING', 'DUPLICATE', undefined])(
  'does not commit from relay status %s or a hash alone',
  async (status) => {
    const { db, chain, start } = setup()
    chain.submit.mockResolvedValue({ hash: 'd'.repeat(64), status })
    chain.confirm.mockResolvedValue('UNKNOWN')
    const result = await start().executeTick(g, 'pending', 'entry', obs)
    expect(result.status).toBe('UNKNOWN')
    expect(chain.confirm).toHaveBeenCalledOnce()
    db.close()
  }
)
it('restarts after redeem and again before sweep without resubmitting either leg', async () => {
  const { db, chain, start } = setup()
  chain.submit.mockResolvedValue({})
  const raw = { ...obs, utilizationBps: 9900 }
  const run = (e) => e.executeTick({ ...g, status: 'revoked' }, 'double', 'exit', raw)
  for (const stage of ['COMMITTED', 'RESERVED']) {
    await expect(
      run(
        start({
          afterTransition: (r) => {
            if (r.leg_status === stage) throw Error('crash')
          },
        })
      )
    ).rejects.toThrow('crash')
  }
  expect((await run(start())).status).toBe('COMMITTED')
  expect(chain.submit.mock.calls.map(([p]) => p.leg)).toEqual([0, 1])
  db.close()
})
it.each([true, false])('prioritizes step_used=%s over a late RPC failure', async (used) => {
  const { chain, start, db } = setup()
  const tick = () => start().executeTick(g, 'late', 'entry', obs)
  expect((await tick()).status).toBe('UNKNOWN')
  chain.stepUsed.mockResolvedValue({ used, ledger: 110 })
  chain.confirm.mockResolvedValue({ status: 'FAILED', tx_hash: 'c'.repeat(64), ledger: 109 })
  expect((await tick()).status).toBe(used ? 'COMMITTED' : 'FAILED')
  expect(chain.submit).toHaveBeenCalledOnce()
  db.close()
})
it('persists the outer hash before polling and recovers a crash during confirmation', async () => {
  const { chain, start, db } = setup()
  const hash = 'd'.repeat(64)
  chain.submit.mockResolvedValue({ hash })
  let signal
  const entered = new Promise((resolve) => {
    signal = resolve
  })
  chain.confirm
    .mockImplementationOnce(() => {
      signal()
      return new Promise(() => {})
    })
    .mockResolvedValue({ status: 'FAILED', tx_hash: hash, ledger: 110 })
  const tick = () => start().executeTick(g, 'crash', 'exit', { ...obs, utilizationBps: 9900 })
  void tick()
  await entered
  expect(await tick()).toMatchObject({
    status: 'FAILED',
    tx_hash: hash,
    reason_code: 'rpc_failed',
    failure_ledger: 110,
  })
  expect(chain.confirm.mock.calls[1][0].tx_hash).toBe(hash)
  expect(chain.submit).toHaveBeenCalledOnce()
  db.close()
})
it('ends a proven pre-dispatch refusal without a retry', async () => {
  const { chain, start, db } = setup()
  chain.submit.mockRejectedValue(Object.assign(Error('refused'), { refused: true }))
  expect(await start().executeTick(g, 'refused', 'entry', obs)).toMatchObject({
    status: 'FAILED',
    reason_code: 'relay_refused',
  })
  db.close()
})

it.each([10, 11])(
  'recovers the original admission after a crash at PROPOSED, cost %i',
  async (costTokens) => {
    const { db, chain, start } = setup()
    const grant = { ...g, mode: 'with-model' }
    const propose = vi.fn(async () => ({ action: 'act', costTokens }))
    const options = { quota: 10, modelAdapter: { id: 'host', propose } }
    chain.submit.mockResolvedValue({})
    try {
      await expect(
        start({
          ...options,
          afterTransition: (r) => {
            if (r.status === 'PROPOSED') throw Error('crash')
          },
        }).executeTick(grant, 'quota', 'entry', obs)
      ).rejects.toThrow('crash')
      const engine = start(options)
      await engine.recoverIncompleteLiveRuns([grant], async () => obs)
      const result = await engine.executeTick(grant, 'quota', 'entry', obs)
      expect(result).toMatchObject({
        cost_tokens: costTokens,
        quota_allowed: costTokens <= 10,
        status: costTokens > 10 ? 'HELD' : 'COMMITTED',
      })
      expect(chain.submit).toHaveBeenCalledTimes(costTokens <= 10 ? 1 : 0)
      expect(propose).toHaveBeenCalledOnce()
      expect(
        db
          .prepare(
            "SELECT count(*) n FROM live_journal WHERE json_extract(snapshot,'$.status')='PROPOSED'"
          )
          .get().n
      ).toBe(1)
    } finally {
      db.close()
    }
  }
)
it('serializes same-owner admission across concurrent permissions and charges each proposal once', async () => {
  const { db, chain, start } = setup()
  let release,
    arrivals = 0
  const both = new Promise((resolve) => {
    release = resolve
  })
  const propose = vi.fn(async () => {
    if (++arrivals === 2) release()
    await both
    return { action: 'act', costTokens: 6 }
  })
  const opts = { quota: 10, modelAdapter: { id: 'host', propose } }
  chain.submit.mockResolvedValue({})
  const grants = ['a', 'b'].map((id) => ({
    ...g,
    permission_id: id.repeat(64),
    mode: 'with-model',
  }))
  try {
    const run = () =>
      Promise.all(grants.map((grant) => start(opts).executeTick(grant, 'race', 'entry', obs)))
    const results = await run()
    expect(results.map((r) => r.status).sort()).toEqual(['COMMITTED', 'HELD'])
    expect(results.find((r) => !r.quota_allowed).reason_code).toBe('quota_exhausted')
    expect(await run()).toEqual(results)
    expect(
      db.prepare("SELECT sum(json_extract(snapshot,'$.cost_tokens')) n FROM live_runs").get().n
    ).toBe(12)
    expect(chain.submit).toHaveBeenCalledOnce()
    expect(propose).toHaveBeenCalledTimes(2)
  } finally {
    db.close()
  }
})
it('keeps a known outer hash when redeem recovery returns another transaction', async () => {
  const { db, chain, start } = setup()
  const hash = 'd'.repeat(64)
  chain.submit.mockResolvedValue({ hash })
  chain.confirm
    .mockResolvedValueOnce('UNKNOWN')
    .mockResolvedValue({ status: 'SUCCESS', tx_hash: 'e'.repeat(64) })
  const tick = () => start().executeTick(g, 'redeem', 'exit', { ...obs, utilizationBps: 9900 })
  try {
    expect(await tick()).toMatchObject({ status: 'UNKNOWN', tx_hash: hash })
    expect(await tick()).toMatchObject({ status: 'UNKNOWN', tx_hash: hash })
    expect(chain.submit).toHaveBeenCalledOnce()
  } finally {
    db.close()
  }
})
it('fails closed on a legacy model proposal missing a quota decision', async () => {
  const { db, chain, start } = setup()
  const grant = { ...g, mode: 'with-model' }
  const propose = vi.fn(async () => ({ action: 'act', costTokens: 5 }))
  try {
    const engine = start({
      quota: 10,
      modelAdapter: { id: 'host', propose },
      afterTransition: (r) => {
        if (r.status === 'PROPOSED') throw Error('crash')
      },
    })
    await expect(engine.executeTick(grant, 'legacy', 'entry', obs)).rejects.toThrow('crash')
    db.exec("UPDATE live_runs SET snapshot=json_remove(snapshot,'$.quota_allowed')")
    expect(await start({ quota: 10 }).executeTick(grant, 'legacy', 'entry', obs)).toMatchObject({
      status: 'HELD',
      reason_code: 'quota_exhausted',
      cost_tokens: 5,
    })
    expect(chain.submit).not.toHaveBeenCalled()
    expect(propose).toHaveBeenCalledOnce()
  } finally {
    db.close()
  }
})

it.each([undefined, null, 0, -1, 1.5, NaN, Infinity, '5', Number.MAX_SAFE_INTEGER + 1])(
  'holds live model entry without measured token usage (%s)',
  async (costTokens) => {
    const { db, chain, start } = setup()
    const grant = { ...g, mode: 'with-model' }
    const propose = vi.fn(async () =>
      costTokens === undefined ? { action: 'act' } : { action: 'act', costTokens }
    )
    const options = { quota: 10, modelAdapter: { id: 'host', propose } }
    try {
      const run = () => start(options).executeTick(grant, 'usage', 'entry', obs)
      const result = await run()
      expect(result).toMatchObject({ status: 'HELD', reason_code: 'model_unavailable' })
      expect(await run()).toEqual(result)
      expect(propose).toHaveBeenCalledOnce()
      expect(chain.submit).not.toHaveBeenCalled()
    } finally {
      db.close()
    }
  }
)

it.each(['PROPOSED', 'VALIDATED', 'RESERVED'])(
  'refuses legacy zero-cost %s on recovery even with quota approval',
  async (status) => {
    const { db, chain, start } = setup()
    const grant = { ...g, mode: 'with-model' }
    const propose = vi.fn(async () => ({ action: 'act', costTokens: 5 }))
    const options = { quota: 10, modelAdapter: { id: 'host', propose } }
    try {
      const engine = start({
        ...options,
        afterTransition: (r) => {
          if (r.status === status) throw Error('crash')
        },
      })
      await expect(engine.executeTick(grant, 'legacy', 'entry', obs)).rejects.toThrow('crash')
      db.exec(
        "UPDATE live_runs SET snapshot=json_set(snapshot,'$.cost_tokens',0,'$.proposal_json',json_set(json_extract(snapshot,'$.proposal_json'),'$.costTokens',0))"
      )
      const restarted = start(options)
      await restarted.recoverIncompleteLiveRuns([grant], async () => obs)
      expect(await restarted.executeTick(grant, 'legacy', 'entry', obs)).toMatchObject({
        status: 'HELD',
        reason_code: 'model_unavailable',
        quota_allowed: true,
      })
      expect(chain.submit).not.toHaveBeenCalled()
      expect(propose).toHaveBeenCalledOnce()
    } finally {
      db.close()
    }
  }
)
