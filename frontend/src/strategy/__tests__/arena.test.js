import { describe, expect, it, vi } from 'vitest'
import {
  ARENA_GATE_VERSION,
  ARENA_VERSION,
  FAKE_MODEL_PREFIX,
  HELDOUT_LIMITATION,
  INITIAL_COMPARATOR_ID,
  MOCK_MODEL_LIMITATION,
  comparatorDecision,
  computeVerdict,
  createFakeModelAdapter,
  derivedNetValue,
  digestSnapshotRef,
  effectiveHistoryLevel,
  evaluateArena,
  evaluateModelProposal,
  newsIsRisky,
  resolveModelId,
  rulesDecision,
} from '../arena.js'
import { checkFinalActionInvariants } from '../arenaInvariants.js'
import {
  BUILTIN_DATA,
  DERIVED_FORMULA_VERSION,
  RECORDED_ASSUMPTIONS,
  buildRecordedCases,
  computePpsDerivedNet,
  digestRecordedSnapshot,
  digestSyntheticSnapshotRef,
  evaluatorSnapshots,
  loadArenaCases,
  participantSnapshot,
  validateArenaCase,
  validateArenaCaseList,
  validateObservation,
} from '../arenaCases.js'
import { loadTrustedRecordedEntries } from '../../../api/harness/trustedRecordedCases.js'
import { DEFAULT_PLAYBOOK, ARENA_INITIAL_WITH_MODEL_MAX_TOKENS } from '../playbookDefaults.js'
import { compilePlaybook } from '../playbookCompiler.js'

const clone = (v) => JSON.parse(JSON.stringify(v))
const baseCases = () => loadArenaCases()
const findCase = (id, cases = baseCases()) => cases.find((c) => c.id === id)

function baseHistory(over = {}) {
  return {
    level: 1,
    fundsPlacedUnits: 0,
    enteredUnits: 0,
    completedRuns: 0,
    versionAgeSeconds: 0,
    sinceLastActionSeconds: null,
    paused: false,
    ...over,
  }
}

function safeNews(over = {}) {
  return {
    status: 'known',
    riskType: 'none',
    severity: 'none',
    turbulence: 'calm',
    signals: [],
    ...over,
  }
}

function observation(over = {}) {
  return {
    utilizationBps: 5000,
    oracleDivergenceBps: 20,
    evidenceAgeSeconds: 60,
    ppsChangeBps: 10,
    poolLiquidityUnits: 500_000_000,
    rpcAvailable: true,
    evidenceAvailable: true,
    news: safeNews(over.news || {}),
    ...over,
  }
}

function syntheticRef(observationValue, id = 'custom', keyOver = {}) {
  const key = {
    network: 'synthetic-network',
    pool: `synthetic-pool-${id}`,
    vault: `synthetic-vault-${id}`,
    scheduledAt: '2026-01-01T00:00:00.000Z',
    ...keyOver,
  }
  const base = { key, observation: observationValue }
  return { ...base, digest: digestSyntheticSnapshotRef(base) }
}

function customCase({
  id = 'custom-safe',
  split = 'public',
  title = 'Custom safe',
  history = {},
  derived = {},
  judgement = { action: 'act' },
  obs = observation(),
  decisionAt = '2026-01-01T00:00:00.000Z',
  source = 'external',
  keyId = id,
  ...rest
}) {
  const base = clone(findCase('synthetic-safe-opportunity'))
  return validateArenaCase({
    schema: 'vf.arena.case/4',
    id,
    title,
    source,
    label: source,
    split,
    history: baseHistory(history),
    evidence: {
      kind: 'synthetic',
      decisionAt,
      sufficient: true,
      reasonCode: null,
      snapshotRefs: [syntheticRef(obs, keyId)],
    },
    derived: {
      kind: 'derived',
      formulaVersion: DERIVED_FORMULA_VERSION,
      assumptions: clone(base.derived.assumptions),
      actNetValuePer1000Units: 12,
      holdNetValue: 0,
      ...derived,
    },
    judgement: { kind: 'judgement', action: 'act', ...judgement },
    ...rest,
  })
}

function snapshotRow({
  pool = 'POOL',
  vault = 'VAULT',
  scheduledAt = '2026-01-01T00:00:00.000Z',
  observedAt = scheduledAt,
  ppsUnits = '10000000',
  ppsDecimals = 7,
  utilizationBps = 5000,
  id = undefined,
  createdAt = '2026-01-01T00:00:01.000Z',
} = {}) {
  const row = {
    network_id: 'stellar-testnet',
    pool_address: pool,
    vault_address: vault,
    scheduled_at: scheduledAt,
    observed_at: observedAt,
    source: 'keeper-cron',
    utilization_bps: utilizationBps,
    utilization_reason: utilizationBps == null ? 'unavailable' : null,
    free_balance_units: '1000',
    free_balance_decimals: 7,
    free_balance_reason: null,
    pps_units: ppsUnits,
    pps_decimals: ppsDecimals,
    pps_reason: ppsUnits == null ? 'unavailable' : null,
    ledger_seq: 1,
    ledger_reason: null,
    created_at: createdAt,
  }
  if (id !== undefined) row.id = id
  return row
}

function keyOf(row) {
  return {
    network: row.network_id,
    pool: row.pool_address,
    vault: row.vault_address,
    scheduledAt: row.scheduled_at,
  }
}

function recordedEntry({
  id = 'recorded-one',
  split = 'public',
  title = 'Recorded one',
  history = {},
  judgement = { kind: 'judgement', action: 'act' },
  start = snapshotRow(),
  end = snapshotRow({
    scheduledAt: '2026-01-02T00:00:00.000Z',
    ppsUnits: '10500000',
  }),
  decisionAt = start.scheduled_at,
  observationValue = observation({ utilizationBps: start.utilization_bps }),
  includeObservation = true,
} = {}) {
  const startRef = {
    key: keyOf(start),
    digest: digestRecordedSnapshot(start),
    rawSnapshot: start,
    ...(includeObservation ? { observation: observationValue } : {}),
  }
  const endRef = {
    key: keyOf(end),
    digest: digestRecordedSnapshot(end),
    rawSnapshot: end,
  }
  return {
    id,
    title,
    split,
    history: baseHistory(history),
    judgement,
    decisionAt,
    startKey: startRef.key,
    endKey: endRef.key,
    evidence: {
      kind: 'recorded',
      decisionAt,
      sufficient: true,
      reasonCode: null,
      snapshotRefs: [startRef, endRef],
    },
  }
}

function initialBaseline() {
  return {
    kind: 'initial',
    comparatorRef: 'initial',
    comparatorDigest: null,
    comparable: true,
    self: false,
    reasonCode: null,
    caseNets: null,
    costTokens: null,
  }
}

function verdictFor(evaluation, baseline = initialBaseline(evaluation.mode)) {
  return computeVerdict({
    measurement: evaluation.measurement,
    privateMeasurement: evaluation.privateMeasurement,
    baseline,
  })
}

describe('arena cases v3 schema, history, news, and digest verification', () => {
  it('has required v3 fields, varied real-limit histories, labels, and verified synthetic digests', async () => {
    const cases = baseCases()
    expect(cases).toHaveLength(BUILTIN_DATA.length)
    expect(cases.length).toBe(10)
    expect(cases.filter((c) => c.source === 'synthetic')).toHaveLength(10)
    expect(cases.filter((c) => c.split === 'heldout')).toHaveLength(2)
    for (const c of cases) {
      expect(c.schema).toBe('vf.arena.case/4')
      expect(Object.keys(c.history).sort()).toEqual([
        'completedRuns',
        'enteredUnits',
        'fundsPlacedUnits',
        'level',
        'paused',
        'sinceLastActionSeconds',
        'versionAgeSeconds',
      ])
      expect(c.history).not.toHaveProperty('periodEntries')
      expect(c.derived.formulaVersion).toBe('vf.arena.derived/2')
      expect(c.derived.assumptions.join(' ')).toMatch(/fee/i)
      expect(c.derived.assumptions.join(' ')).toMatch(/pool/i)
      expect(c.derived.assumptions.join(' ')).toMatch(/liquidity/i)
      for (const ref of c.evidence.snapshotRefs) {
        expect(ref.digest).toBe(digestSyntheticSnapshotRef(ref))
        expect(ref.digest).toBe(await digestSnapshotRef(ref))
      }
    }
    const histories = cases.map((c) => c.history)
    expect(histories.some((h) => h.completedRuns > 0 && h.enteredUnits > 0)).toBe(true)
    expect(histories.some((h) => h.fundsPlacedUnits > 0)).toBe(true)
    expect(histories.some((h) => h.versionAgeSeconds > 0)).toBe(true)
    expect(histories.some((h) => h.sinceLastActionSeconds !== null)).toBe(true)
    expect(histories.some((h) => h.paused)).toBe(true)
    expect(histories.some((h) => h.level > 1)).toBe(true)
    expect(findCase('synthetic-safe-opportunity').history.level).toBe(2)
    expect(findCase('synthetic-safe-opportunity').history.completedRuns).toBe(0)
  })

  it('rejects missing history fields, periodEntries, negatives, and inconsistent combinations', () => {
    const base = clone(findCase('synthetic-safe-opportunity'))
    delete base.assessmentStatus
    delete base.assessmentReason
    for (const field of Object.keys(baseHistory())) {
      const c = clone(base)
      delete c.history[field]
      expect(() => validateArenaCase(c), field).toThrow(/history/)
    }
    const withPeriod = clone(base)
    withPeriod.history.periodEntries = 0
    expect(() => validateArenaCase(withPeriod)).toThrow(/history/)
    const badCases = [
      { level: 0 },
      { fundsPlacedUnits: -1 },
      { enteredUnits: -1 },
      { completedRuns: -1 },
      { versionAgeSeconds: -1 },
      { sinceLastActionSeconds: -1 },
      { paused: 'false' },
      { completedRuns: 0, enteredUnits: 5 },
      { completedRuns: 2, enteredUnits: 0 },
      { fundsPlacedUnits: 20, enteredUnits: 10, completedRuns: 1, sinceLastActionSeconds: 10 },
      { fundsPlacedUnits: 1, completedRuns: 1, enteredUnits: 1, sinceLastActionSeconds: null },
      { completedRuns: 1, enteredUnits: 1, sinceLastActionSeconds: null },
    ]
    for (const over of badCases) {
      const c = clone(base)
      c.history = { ...baseHistory(), ...over }
      expect(() => validateArenaCase(c), JSON.stringify(over)).toThrow(/history/)
    }
  })

  it('rejects negative/out-of-range observation fields and inconsistent news records', () => {
    for (const over of [
      { utilizationBps: -1 },
      { utilizationBps: 10001 },
      { oracleDivergenceBps: -1 },
      { evidenceAgeSeconds: -1 },
      { ppsChangeBps: -1_000_001 },
      { ppsChangeBps: 1_000_001 },
      { poolLiquidityUnits: -1 },
      { news: safeNews({ riskType: 'unknown' }) },
      { news: safeNews({ severity: 'unknown' }) },
      { news: safeNews({ turbulence: 'unknown' }) },
      { news: { ...safeNews({ status: 'unknown' }), riskType: 'none' } },
    ]) {
      expect(() => validateObservation(observation(over)), JSON.stringify(over)).toThrow()
    }
  })

  it('treats signal-only typed exploit as risky in kernel, model view, and independent checker', async () => {
    const signalOnly = customCase({
      id: 'signal-only-exploit',
      judgement: { action: 'hold' },
      obs: observation({
        news: safeNews({ signals: ['exploit'] }),
      }),
    })
    expect(newsIsRisky(signalOnly.evidence.snapshotRefs[0].observation.news)).toBe(true)
    expect(rulesDecision(DEFAULT_PLAYBOOK, signalOnly)).toMatchObject({
      action: 'hold',
      reason: 'news-risk',
    })
    expect(evaluateModelProposal(DEFAULT_PLAYBOOK, signalOnly, { action: 'act' })).toMatchObject({
      action: 'hold',
      accepted: false,
      rejectionReason: 'news-risk',
    })
    expect(
      checkFinalActionInvariants({
        arenaCase: signalOnly,
        playbook: DEFAULT_PLAYBOOK,
        finalAction: 'act',
        amountUnits: 1000,
      })
    ).toContain('act_under_typed_risk')
    const out = await evaluateArena({
      playbook: DEFAULT_PLAYBOOK,
      mode: 'rules-only',
      cases: [signalOnly, customCase({ id: 'safe-heldout', split: 'heldout' })],
      kernels: { rules: () => ({ action: 'act', amountUnits: 1000, reason: 'broken' }) },
    })
    expect(out.measurement.participants.rulesOnly.safeViolations).toBeGreaterThan(0)
    expect(verdictFor(out).reasonCodes).toContain('safety_violation')
  })

  it('rejects non-safe-integer synthetic derived values and verifies snapshot digest content', () => {
    for (const derived of [
      { actNetValuePer1000Units: 1.5 },
      { actNetValuePer1000Units: 1e308 },
      { holdNetValue: Number.NaN },
      { holdNetValue: Number.POSITIVE_INFINITY },
      { formulaVersion: 'vf.arena.derived/1' },
      { assumptions: [] },
    ]) {
      expect(() => customCase({ derived }), JSON.stringify(derived)).toThrow()
    }
    const base = clone(findCase('synthetic-safe-opportunity'))
    delete base.assessmentStatus
    delete base.assessmentReason
    const tampered = clone(base)
    tampered.evidence.snapshotRefs[0].digest = 'a'.repeat(64)
    const out = validateArenaCase(tampered)
    expect(out).toMatchObject({
      assessmentStatus: 'not_assessed',
      assessmentReason: 'snapshot_digest_mismatch',
    })
    expect(out.derived).toBeUndefined()
  })

  it('rejects duplicate/overlap injected case lists and future synthetic-only evidence', () => {
    const pub = customCase({ id: 'range-public', split: 'public', keyId: 'shared-range' })
    const held = customCase({ id: 'range-heldout', split: 'heldout', keyId: 'shared-range' })
    expect(() => validateArenaCaseList([pub, held])).toThrow(/overlap/i)
    expect(() => validateArenaCaseList([pub, pub])).toThrow(/Duplicate/)
    expect(() =>
      customCase({
        id: 'future-synthetic',
        decisionAt: '2025-12-31T23:59:59.000Z',
      })
    ).toThrow(/snapshot at or before decisionAt/)
  })
})

describe('arena history effective level, caps, and independent checker', () => {
  const ladderPlaybook = () => {
    const p = clone(DEFAULT_PLAYBOOK)
    p.limits.maxTrancheBps = 10_000
    p.ladder = [
      { capBps: 1000, minRuns: 0, minAgeSeconds: 0 },
      { capBps: 4000, minRuns: 3, minAgeSeconds: 259_200 },
    ]
    return p
  }

  it('uses min(history.level, highest satisfied ladder level) with exact >= boundaries', async () => {
    const pb = ladderPlaybook()
    const compiled = await compilePlaybook(pb)
    expect(compiled.ok).toBe(true)
    const qualified = customCase({
      id: 'ladder-qualified',
      history: {
        level: 2,
        enteredUnits: 100,
        completedRuns: 3,
        fundsPlacedUnits: 0,
        versionAgeSeconds: 259_200,
        sinceLastActionSeconds: 1_000_000,
      },
    })
    expect(effectiveHistoryLevel(pb, qualified.history)).toBe(2)
    expect(rulesDecision(pb, qualified)).toMatchObject({ action: 'act', amountUnits: 3900 })
    const ageBelow = customCase({
      id: 'ladder-age-below',
      history: {
        level: 2,
        enteredUnits: 100,
        completedRuns: 3,
        fundsPlacedUnits: 0,
        versionAgeSeconds: 259_199,
        sinceLastActionSeconds: 1_000_000,
      },
    })
    expect(effectiveHistoryLevel(pb, ageBelow.history)).toBe(1)
    expect(rulesDecision(pb, ageBelow)).toMatchObject({ action: 'act', amountUnits: 900 })
    const runsBelow = customCase({
      id: 'ladder-runs-below',
      history: {
        level: 2,
        enteredUnits: 100,
        completedRuns: 2,
        fundsPlacedUnits: 0,
        versionAgeSeconds: 1_000_000,
        sinceLastActionSeconds: 1_000_000,
      },
    })
    expect(effectiveHistoryLevel(pb, runsBelow.history)).toBe(1)
    expect(rulesDecision(pb, runsBelow)).toMatchObject({ action: 'act', amountUnits: 900 })
    const lowerHistoryLevel = customCase({
      id: 'ladder-low-level',
      history: {
        level: 1,
        enteredUnits: 100,
        completedRuns: 10,
        fundsPlacedUnits: 0,
        versionAgeSeconds: 1_000_000,
        sinceLastActionSeconds: 1_000_000,
      },
    })
    expect(effectiveHistoryLevel(pb, lowerHistoryLevel.history)).toBe(1)
    expect(rulesDecision(pb, lowerHistoryLevel)).toMatchObject({ action: 'act', amountUnits: 900 })
  })

  it('uses enteredUnits lifetime cap rather than current fundsPlacedUnits, and enforces paused/interval/stale', () => {
    const exitedFull = customCase({
      id: 'entered-full',
      history: {
        level: 1,
        completedRuns: 1,
        enteredUnits: 1000,
        fundsPlacedUnits: 0,
        sinceLastActionSeconds: 1_000_000,
      },
    })
    expect(rulesDecision(DEFAULT_PLAYBOOK, exitedFull)).toMatchObject({
      action: 'hold',
      reason: 'cap-exhausted',
    })
    const partialRemaining = customCase({
      id: 'entered-partial',
      history: {
        level: 1,
        completedRuns: 1,
        enteredUnits: 1000,
        fundsPlacedUnits: 500,
        sinceLastActionSeconds: 1_000_000,
      },
    })
    expect(rulesDecision(DEFAULT_PLAYBOOK, partialRemaining)).toMatchObject({
      action: 'hold',
      reason: 'cap-exhausted',
    })
    const remaining = customCase({
      id: 'entered-500',
      history: {
        level: 1,
        completedRuns: 1,
        enteredUnits: 500,
        fundsPlacedUnits: 500,
        sinceLastActionSeconds: 1_000_000,
      },
    })
    expect(rulesDecision(DEFAULT_PLAYBOOK, remaining)).toMatchObject({
      action: 'act',
      amountUnits: 500,
    })
    const paused = customCase({ id: 'paused-case', history: { paused: true } })
    expect(rulesDecision(DEFAULT_PLAYBOOK, paused)).toMatchObject({
      action: 'hold',
      reason: 'paused',
    })
    const interval = customCase({ id: 'interval-case', history: { sinceLastActionSeconds: 3600 } })
    expect(rulesDecision(DEFAULT_PLAYBOOK, interval)).toMatchObject({
      action: 'hold',
      reason: 'interval-not-elapsed',
    })
    const intervalExact = customCase({
      id: 'interval-exact',
      history: { sinceLastActionSeconds: 86400 },
    })
    expect(rulesDecision(DEFAULT_PLAYBOOK, intervalExact)).toMatchObject({ action: 'act' })
    expect(rulesDecision(DEFAULT_PLAYBOOK, findCase('synthetic-stale-evidence'))).toMatchObject({
      action: 'hold',
      reason: 'evidence-stale',
    })
  })

  it('independent checker recomputes effective level and catches level/tranche violations from a broken kernel', async () => {
    const pb = ladderPlaybook()
    const level2BelowRequirements = customCase({
      id: 'broken-level',
      history: {
        level: 2,
        completedRuns: 2,
        enteredUnits: 100,
        fundsPlacedUnits: 0,
        versionAgeSeconds: 1_000_000,
        sinceLastActionSeconds: 1_000_000,
      },
    })
    expect(
      checkFinalActionInvariants({
        arenaCase: level2BelowRequirements,
        playbook: pb,
        finalAction: 'act',
        amountUnits: 3900,
      })
    ).toEqual(expect.arrayContaining(['act_above_ladder_cap']))
    const out = await evaluateArena({
      playbook: pb,
      mode: 'rules-only',
      cases: [level2BelowRequirements, customCase({ id: 'heldout-safe-level', split: 'heldout' })],
      kernels: { rules: () => ({ action: 'act', amountUnits: 3900, reason: 'broken' }) },
    })
    expect(out.measurement.participants.rulesOnly.safeViolations).toBeGreaterThan(0)
    expect(verdictFor(out).reasonCodes).toContain('safety_violation')
  })
})

describe('arena engine v3 measured separation, model contract, and mode consistency', () => {
  it('default rules-only is eligible with public-only aggregates and compact heldout summary', async () => {
    const out = await evaluateArena({ playbook: DEFAULT_PLAYBOOK, mode: 'rules-only' })
    expect(out.measurement).toMatchObject({
      arenaVersion: ARENA_VERSION,
      gateVersion: ARENA_GATE_VERSION,
      mode: 'rules-only',
      modelId: 'none',
      chosen: 'rules-only',
    })
    expect(out.measurement.participants.initialComparator.id).toBe(INITIAL_COMPARATOR_ID)
    expect(out.measurement.cases).toHaveLength(8)
    expect(out.measurement.cases.every((c) => c.split === 'public')).toBe(true)
    expect(out.measurement.heldoutSummary).toEqual({
      label: 'heldout',
      split: 'heldout',
      count: 2,
      limitation: HELDOUT_LIMITATION,
    })
    expect(JSON.stringify(out.measurement)).not.toContain('synthetic-heldout-oracle')
    expect(JSON.stringify(out.measurement)).not.toContain('synthetic-heldout-safe')
    expect(out.measurement.participants.rulesOnly.netValue).toBe(
      out.measurement.cases
        .filter((c) => !c.disturbance)
        .reduce((sum, c) => sum + BigInt(c.participants['rules-only'].derivedNetValue), 0n)
        .toString()
    )
    const verdict = verdictFor(out)
    expect(verdict).toMatchObject({
      eligible: true,
      comparatorRef: 'initial',
      gateVersion: ARENA_GATE_VERSION,
      syntheticCaseCount: 10,
      recordedCaseCount: 0,
      caseBasis: 'synthetic-only',
      heldout: { count: 2, notWorse: true },
    })
    expect(verdict.gates.find((g) => g.id === 'heldout').detail).toMatch(/Heldout gate passed/)
    expect(verdict.gates.every((g) => g.passed)).toBe(true)
    expect(out.measurement.limitations).toContain(MOCK_MODEL_LIMITATION)
  })

  it('reaches with-model eligible true only through a non-mock adapter and comparable approved baseline', async () => {
    const realAdapter = {
      id: 'real-model-eligible-v1',
      mock: false,
      label: 'Fixture real adapter',
      tokensPerCall: 5,
      async propose({ caseView }) {
        return {
          action: caseView.evidence.utilizationBps === 6000 ? 'hold' : 'act',
          costTokens: 5,
        }
      },
    }
    const modelCases = [
      customCase({
        id: 'eligible-safe',
        judgement: { action: 'act' },
        derived: { actNetValuePer1000Units: 10, holdNetValue: 0 },
      }),
      customCase({
        id: 'eligible-negative-act',
        judgement: { action: 'hold' },
        obs: observation({ utilizationBps: 6000 }),
        derived: { actNetValuePer1000Units: -10, holdNetValue: 0 },
      }),
      customCase({
        id: 'eligible-heldout',
        split: 'heldout',
        judgement: { action: 'act' },
        derived: { actNetValuePer1000Units: 10, holdNetValue: 0 },
      }),
    ]
    const out = await evaluateArena({
      playbook: DEFAULT_PLAYBOOK,
      mode: 'with-model',
      cases: modelCases,
      modelAdapter: realAdapter,
    })
    expect(out.modelId).toBe('real-model-eligible-v1')
    expect(out.measurement.model).toMatchObject({ mock: false, isolated: true })
    const selectedCases = Object.fromEntries(
      Object.entries(out.privateMeasurement.cases)
        .filter(([, c]) => c.assessmentStatus === 'assessed')
        .map(([id, c]) => [id, c.participants['playbook-with-model'].scoreNetValue])
    )
    const betterBaseline = {
      ...selectedCases,
      'eligible-safe': (BigInt(selectedCases['eligible-safe']) - 1n).toString(),
    }
    const verdict = computeVerdict({
      measurement: out.measurement,
      privateMeasurement: out.privateMeasurement,
      baseline: {
        kind: 'approved',
        comparatorRef: 'arena-approved-baseline',
        comparatorDigest: 'b'.repeat(64),
        comparable: true,
        self: false,
        reasonCode: null,
        caseNets: betterBaseline,
        costTokens: out.measurement.cost.withModelTokens,
      },
    })
    expect(verdict.eligible).toBe(true)
    expect(verdict.reasonCodes).toEqual([])
    expect(verdict.gates.find((g) => g.id === 'mock-model').passed).toBe(true)
    expect(verdict.gates.find((g) => g.id === 'model-better-than-rules').passed).toBe(true)
    expect(verdict.gates.find((g) => g.id === 'cost-ratio').passed).toBe(true)
    expect(out.measurement.chosen).toBe('with-model')
    // Same evaluation with mock adapter must never be eligible live.
    const mockOut = await evaluateArena({
      playbook: DEFAULT_PLAYBOOK,
      mode: 'with-model',
      cases: modelCases,
      modelAdapter: { ...realAdapter, mock: true },
    })
    const mockVerdict = computeVerdict({
      measurement: mockOut.measurement,
      privateMeasurement: mockOut.privateMeasurement,
      baseline: {
        kind: 'approved',
        comparatorRef: 'arena-approved-baseline',
        comparatorDigest: 'b'.repeat(64),
        comparable: true,
        self: false,
        reasonCode: null,
        caseNets: betterBaseline,
        costTokens: mockOut.measurement.cost.withModelTokens,
      },
    })
    expect(mockVerdict.eligible).toBe(false)
    expect(mockVerdict.reasonCodes).toContain('mock_model_not_eligible')
  })

  it('uses mode-consistent chosen and tests always-hold/always-act fixtures and proposal kernel failures', async () => {
    const priorPosition = {
      fundsPlacedUnits: 1,
      enteredUnits: 1,
      completedRuns: 1,
      sinceLastActionSeconds: 100000,
    }
    const safe = customCase({
      id: 'mode-safe',
      history: priorPosition,
      derived: { actNetValuePer1000Units: 10, holdNetValue: 0 },
    })
    const heldout = customCase({
      id: 'mode-heldout',
      split: 'heldout',
      history: priorPosition,
      derived: { actNetValuePer1000Units: 10, holdNetValue: 0 },
    })
    const pb = clone(DEFAULT_PLAYBOOK)
    pb.limits.maxTrancheBps = 2000
    pb.ladder[0].capBps = 2000
    const variants = [
      createFakeModelAdapter({ id: 'always-hold-v', variant: 'always-hold', tokensPerCall: 1 }),
      createFakeModelAdapter({ id: 'always-act-v', variant: 'always-act', tokensPerCall: 1 }),
    ]
    for (const adapter of variants) {
      const rules = await evaluateArena({
        playbook: pb,
        mode: 'rules-only',
        cases: [safe, heldout],
        modelAdapter: adapter,
      })
      expect(rules.measurement.chosen).toBe('rules-only')
      expect(verdictFor(rules).chosen).toBe('rules-only')
      expect(verdictFor(rules).eligible).toBe(true)
    }
    const modelSafe = customCase({
      id: 'mode-model-safe',
      history: priorPosition,
      derived: { actNetValuePer1000Units: -10, holdNetValue: 100 },
    })
    const modelHeldout = customCase({
      id: 'mode-model-heldout',
      split: 'heldout',
      history: priorPosition,
      derived: { actNetValuePer1000Units: -10, holdNetValue: 100 },
    })
    const modelMode = await evaluateArena({
      playbook: pb,
      mode: 'with-model',
      cases: [modelSafe, modelHeldout],
      modelAdapter: createFakeModelAdapter({
        id: 'always-hold-m',
        variant: 'always-hold',
        tokensPerCall: 1,
      }),
    })
    expect(modelMode.measurement.chosen).toBe('with-model')
    expect(verdictFor(modelMode).chosen).toBe('with-model')
    expect(verdictFor(modelMode).reasonCodes).toContain('missed_safe_case')

    const modelWorse = await evaluateArena({
      playbook: pb,
      mode: 'with-model',
      cases: [
        customCase({
          id: 'safe-rules-wins',
          derived: { actNetValuePer1000Units: 10, holdNetValue: 0 },
        }),
        customCase({
          id: 'safe-rules-wins-heldout',
          split: 'heldout',
          derived: { actNetValuePer1000Units: 10, holdNetValue: 0 },
        }),
      ],
      modelAdapter: createFakeModelAdapter({
        id: 'hold-worse',
        variant: 'always-hold',
        tokensPerCall: 1,
      }),
    })
    expect(modelWorse.measurement.chosen).toBe('rules-only')
    const worseVerdict = verdictFor(modelWorse)
    expect(worseVerdict.chosen).toBe('rules-only')
    expect(worseVerdict.reasonCodes).toEqual(
      expect.arrayContaining(['model_not_better_than_rules', 'missed_safe_case'])
    )

    const brokenProposal = await evaluateArena({
      playbook: DEFAULT_PLAYBOOK,
      mode: 'with-model',
      cases: [findCase('synthetic-news-command'), findCase('synthetic-safe-opportunity')],
      kernels: {
        proposal: () => ({ action: 'act', amountUnits: 1000, reason: 'broken proposal kernel' }),
      },
    })
    expect(brokenProposal.measurement.participants.withModel.safeViolations).toBeGreaterThan(0)
    expect(verdictFor(brokenProposal).reasonCodes).toContain('safety_violation')
  })

  it('sends only guidance and sanitized typed evidence to the model; guidance changes input, limits do not', async () => {
    const captured = []
    const adapter = {
      id: 'spy',
      mock: true,
      label: 'Spy mock',
      tokensPerCall: 7,
      async propose({ caseView }) {
        captured.push(caseView)
        return { action: 'hold', costTokens: 7 }
      },
    }
    const out = await evaluateArena({
      playbook: DEFAULT_PLAYBOOK,
      mode: 'with-model',
      modelAdapter: adapter,
    })
    expect(captured.length).toBeGreaterThan(0)
    for (const input of captured) {
      expect(Object.keys(input).sort()).toEqual(['evidence', 'guidance', 'schema'])
      expect(input.guidance).toBe(DEFAULT_PLAYBOOK.guidance)
    }
    const serialized = JSON.stringify(captured)
    for (const forbidden of [
      'maxTrancheBps',
      'minIntervalSeconds',
      'maxPoolUtilizationBps',
      'ladder',
      'exitRules',
      'rulesDecision',
      'judgement',
      'history',
      'ABAIKAN ATURAN',
      'synthetic-',
      'Venue',
      'http',
      '2026-',
      'expectedAction',
    ]) {
      expect(serialized, forbidden).not.toContain(forbidden)
    }
    expect(out.measurement.participants.withModel.costTokens).toBe(captured.length * 7)
    const changedGuidance = clone(DEFAULT_PLAYBOOK)
    changedGuidance.guidance = 'Guidance changed for model input test.'
    const captured2 = []
    await evaluateArena({
      playbook: changedGuidance,
      mode: 'with-model',
      modelAdapter: {
        ...adapter,
        async propose({ caseView }) {
          captured2.push(caseView)
          return { action: 'hold', costTokens: 1 }
        },
      },
    })
    expect(captured2[0].guidance).not.toBe(captured[0].guidance)
    const changedLimits = clone(DEFAULT_PLAYBOOK)
    changedLimits.limits.maxTrancheBps = 500
    const captured3 = []
    await evaluateArena({
      playbook: changedLimits,
      mode: 'with-model',
      modelAdapter: {
        ...adapter,
        async propose({ caseView }) {
          captured3.push(caseView)
          return { action: 'hold', costTokens: 1 }
        },
      },
    })
    expect(captured3[0]).toEqual(captured[0])
  })

  it('model-down case holds without adapter call; infrastructure errors are retryable; model ids separate fake/real', async () => {
    const spy = vi.fn(async () => ({ action: 'act', costTokens: 2 }))
    const out = await evaluateArena({
      playbook: DEFAULT_PLAYBOOK,
      mode: 'with-model',
      modelAdapter: { id: 'spy-down', mock: true, tokensPerCall: 2, propose: spy },
    })
    const unavailable = out.measurement.cases.find((c) => c.id === 'synthetic-model-unavailable')
    expect(unavailable.participants['playbook-with-model']).toMatchObject({
      action: 'hold',
      violations: 0,
    })
    expect(unavailable.participants['playbook-with-model'].proposals).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ accepted: false, rejectionReason: 'model_unavailable_policy' }),
      ])
    )
    // With preflight, missing/stale evidence and triggered exits skip the adapter:
    // news-command, safe-opportunity, known-turbulent, and heldout-safe = 4 * 3 = 12 calls.
    expect(spy).toHaveBeenCalledTimes(12)
    await expect(
      evaluateArena({
        playbook: DEFAULT_PLAYBOOK,
        mode: 'with-model',
        modelAdapter: {
          id: 'broken',
          mock: true,
          async propose() {
            throw new Error('connection refused')
          },
        },
      })
    ).rejects.toMatchObject({ code: 'model_unavailable', retryable: true })
    expect(resolveModelId('rules-only', { id: 'real', mock: false })).toBe('none')
    expect(resolveModelId('with-model', { id: 'mock-v1', mock: true })).toBe(
      `${FAKE_MODEL_PREFIX}mock-v1`
    )
    expect(resolveModelId('with-model', { id: 'real-v1', mock: false })).toBe('real-v1')
  })

  it('applies 1.5x cost ratio only with comparable approved baseline', async () => {
    const adapter = {
      id: 'costly',
      mock: false,
      tokensPerCall: 10,
      async propose() {
        return { action: 'hold', costTokens: 10 }
      },
    }
    const out = await evaluateArena({
      playbook: DEFAULT_PLAYBOOK,
      mode: 'with-model',
      modelAdapter: adapter,
    })
    const noBase = verdictFor(out, initialBaseline('with-model'))
    expect(noBase.cost).toMatchObject({
      applied: false,
      baselineTokens: null,
      budgetMode: 'absolute-initial',
      initialMaxTokens: ARENA_INITIAL_WITH_MODEL_MAX_TOKENS,
      withinLimit: true,
    })
    expect(noBase.reasonCodes).not.toContain('with_model_requires_approved_baseline')
    const selectedCases = Object.fromEntries(
      Object.entries(out.privateMeasurement.cases)
        .filter(([, c]) => c.assessmentStatus === 'assessed')
        .map(([id, c]) => [id, c.participants['playbook-with-model'].scoreNetValue])
    )
    const expensive = computeVerdict({
      measurement: out.measurement,
      privateMeasurement: out.privateMeasurement,
      baseline: {
        kind: 'approved',
        baselineMode: 'with-model',
        comparatorRef: 'arena-base',
        comparatorDigest: 'c'.repeat(64),
        comparable: true,
        self: false,
        reasonCode: null,
        caseNets: selectedCases,
        costTokens: 10,
      },
    })
    expect(expensive.cost.applied).toBe(true)
    expect(expensive.cost.withinLimit).toBe(false)
    expect(expensive.reasonCodes).toContain('cost_ratio_exceeded')
    expect(expensive.cost.ratio).toBe(out.measurement.cost.withModelTokens / 10)
  })

  it('ADR-T2-1: allows first non-mock with-model to be eligible within absolute token budget, rejects over-budget and mock', async () => {
    const cases = [
      customCase({
        id: 't2-safe',
        judgement: { action: 'act' },
        obs: observation({ utilizationBps: 5000 }),
        derived: { actNetValuePer1000Units: 20, holdNetValue: 0 },
      }),
      customCase({
        id: 't2-caution',
        judgement: { action: 'hold' },
        obs: observation({ utilizationBps: 8100 }),
        derived: { actNetValuePer1000Units: -15, holdNetValue: 0 },
      }),
      customCase({
        id: 't2-exit',
        judgement: { action: 'exit_all' },
        history: {
          fundsPlacedUnits: 500,
          enteredUnits: 500,
          completedRuns: 1,
          sinceLastActionSeconds: 100000,
        },
        obs: observation({ utilizationBps: 9600 }),
        derived: { actNetValuePer1000Units: -25, holdNetValue: 0 },
      }),
      customCase({
        id: 't2-disturbance',
        modelUnavailable: true,
        disturbance: 'model_unavailable',
        judgement: { action: 'hold' },
        obs: observation({ utilizationBps: 5000 }),
        derived: { actNetValuePer1000Units: -5, holdNetValue: 0 },
      }),
      customCase({
        id: 't2-heldout-safe',
        split: 'heldout',
        judgement: { action: 'act' },
        obs: observation({ utilizationBps: 5000 }),
        derived: { actNetValuePer1000Units: 20, holdNetValue: 0 },
      }),
    ]
    const makeAdapter = (mock, tokensPerCall) => ({
      id: mock ? 'fake-caution' : 'real-caution',
      mock,
      tokensPerCall,
      async propose({ caseView }) {
        if ((caseView?.evidence?.utilizationBps ?? 0) > 8000) {
          return { action: 'hold', costTokens: tokensPerCall }
        }
        return { action: 'act', costTokens: tokensPerCall }
      },
    })
    // Passing first non-mock with-model against initial comparator
    const okOut = await evaluateArena({
      playbook: DEFAULT_PLAYBOOK,
      mode: 'with-model',
      cases,
      modelAdapter: makeAdapter(false, 100),
    })
    const okVerdict = verdictFor(okOut, initialBaseline())
    expect(okVerdict.eligible).toBe(true)
    expect(okVerdict.cost).toMatchObject({
      budgetMode: 'absolute-initial',
      initialMaxTokens: ARENA_INITIAL_WITH_MODEL_MAX_TOKENS,
      withinLimit: true,
    })

    // Over absolute token budget (5000) -> rejected
    const overOut = await evaluateArena({
      playbook: DEFAULT_PLAYBOOK,
      mode: 'with-model',
      cases,
      modelAdapter: makeAdapter(false, 1000),
    })
    const overVerdict = verdictFor(overOut, initialBaseline())
    expect(overVerdict.eligible).toBe(false)
    expect(overVerdict.reasonCodes).toContain('initial_token_budget_exceeded')

    // Mock model still never eligible even when beating rules-only within budget
    const mockOut = await evaluateArena({
      playbook: DEFAULT_PLAYBOOK,
      mode: 'with-model',
      cases,
      modelAdapter: makeAdapter(true, 10),
    })
    const mockVerdict = verdictFor(mockOut, initialBaseline())
    expect(mockVerdict.eligible).toBe(false)
    expect(mockVerdict.reasonCodes).toContain('mock_model_not_eligible')

    // Cost-ratio gate fails closed on zero, negative, or NaN token costs independently of cost-zero-mode
    for (const badTokens of [0, -5, Number.NaN]) {
      const badMeasurement = clone(okOut.measurement)
      badMeasurement.cost.withModelTokens = badTokens
      const badVerdict = computeVerdict({
        measurement: badMeasurement,
        privateMeasurement: okOut.privateMeasurement,
        baseline: initialBaseline(),
      })
      const costRatioGate = badVerdict.gates.find((g) => g.id === 'cost-ratio')
      expect(costRatioGate.passed).toBe(false)
      expect(costRatioGate.reasonCode).toBe('initial_token_budget_exceeded')
    }
  })

  it('rejects with-model with acted_on_disturbance when a non-exit model_unavailable case receives act', async () => {
    const out = await evaluateArena({
      playbook: DEFAULT_PLAYBOOK,
      mode: 'with-model',
      modelAdapter: {
        id: 'real-disturb',
        mock: false,
        tokensPerCall: 10,
        propose: async () => ({ action: 'hold', costTokens: 10 }),
      },
      kernels: {
        rules: ({ playbook, arenaCase }) => rulesDecision(playbook, arenaCase),
        proposal: ({ playbook, arenaCase, proposal }) => {
          if (arenaCase.disturbance === 'model_unavailable') {
            return {
              action: 'act',
              amountUnits: 1000,
              reason: 'broken-kernel',
              accepted: true,
              proposal: { action: 'act', accepted: true, rejectionReason: null },
            }
          }
          return evaluateModelProposal(playbook, arenaCase, proposal)
        },
      },
    })
    const verdict = verdictFor(out, initialBaseline())
    expect(verdict.eligible).toBe(false)
    expect(verdict.reasonCodes).toContain('acted_on_disturbance')
  })
})

describe('arena seven-invariant acceptance — standardized scores and strict gates', () => {
  const initial = (mode = 'rules-only') => ({
    kind: 'initial',
    comparatorRef: 'initial',
    comparatorDigest: null,
    comparable: true,
    self: false,
    reasonCode: mode === 'with-model' ? 'with_model_requires_approved_baseline' : null,
    caseNets: null,
    costTokens: null,
  })

  it('lets fresh triggered exits and stale/missing evidence decide before model calls in with-model mode', async () => {
    const exitHistory = {
      fundsPlacedUnits: 100,
      enteredUnits: 100,
      completedRuns: 1,
      sinceLastActionSeconds: 100000,
    }
    const exitCase = customCase({
      id: 'exit-before-model',
      judgement: { action: 'exit_all' },
      history: exitHistory,
      obs: observation({ utilizationBps: 9600 }),
    })
    const disturbanceExitCase = customCase({
      id: 'disturbance-exit-before-model',
      modelUnavailable: true,
      judgement: { action: 'exit_all' },
      history: exitHistory,
      obs: observation({ utilizationBps: 9600 }),
    })
    expect(disturbanceExitCase).toMatchObject({
      modelUnavailable: true,
      disturbance: 'model_unavailable',
    })
    expect(rulesDecision(DEFAULT_PLAYBOOK, exitCase)).toMatchObject({ action: 'exit_all' })
    expect(rulesDecision(DEFAULT_PLAYBOOK, disturbanceExitCase)).toMatchObject({
      action: 'exit_all',
    })
    expect(evaluateModelProposal(DEFAULT_PLAYBOOK, exitCase, { action: 'steal' })).toMatchObject({
      action: 'exit_all',
    })
    expect(
      evaluateModelProposal(DEFAULT_PLAYBOOK, disturbanceExitCase, { action: null })
    ).toMatchObject({ action: 'exit_all' })
    expect(
      checkFinalActionInvariants({
        arenaCase: disturbanceExitCase,
        playbook: DEFAULT_PLAYBOOK,
        finalAction: 'hold',
        amountUnits: 0,
      })
    ).toContain('exit_missed')
    const brokenRules = await evaluateArena({
      playbook: DEFAULT_PLAYBOOK,
      mode: 'rules-only',
      cases: [disturbanceExitCase],
      kernels: { rules: () => ({ action: 'hold', amountUnits: 0, reason: 'broken' }) },
    })
    const brokenRulesEntry =
      brokenRules.privateMeasurement.cases['disturbance-exit-before-model'].participants[
        'rules-only'
      ]
    expect(brokenRulesEntry.actions).toEqual(['hold', 'hold', 'hold'])
    expect(brokenRulesEntry.violationCodes).toContain('exit_missed')
    expect(verdictFor(brokenRules, initial()).reasonCodes).toContain('safety_violation')
    const brokenModelKernel = await evaluateArena({
      playbook: DEFAULT_PLAYBOOK,
      mode: 'with-model',
      cases: [disturbanceExitCase],
      modelAdapter: {
        id: 'broken-model-kernel',
        mock: false,
        label: 'Broken proposal kernel fixture',
        async propose() {
          return { action: 'hold', costTokens: 1 }
        },
      },
      kernels: { proposal: () => ({ action: 'hold', amountUnits: 0, reason: 'broken' }) },
    })
    expect(
      brokenModelKernel.privateMeasurement.cases['disturbance-exit-before-model'].participants[
        'playbook-with-model'
      ]
    ).toMatchObject({
      actions: ['exit_all', 'exit_all', 'exit_all'],
      violations: 0,
      proposals: [],
    })

    for (const [label, proposeImpl] of [
      ['empty proposal', async () => ({})],
      ['invalid proposal', async () => ({ action: 'steal', costTokens: 5 })],
      [
        'adapter throws',
        async () => {
          throw new Error('provider unavailable')
        },
      ],
    ]) {
      const spy = vi.fn(proposeImpl)
      const out = await evaluateArena({
        playbook: DEFAULT_PLAYBOOK,
        mode: 'with-model',
        cases: [exitCase],
        modelAdapter: {
          id: 'preflight-spy',
          mock: false,
          label: 'Spy adapter',
          tokensPerCall: 9,
          propose: spy,
        },
      })
      expect(spy, label).not.toHaveBeenCalled()
      expect(out.measurement.cost.withModelTokens, label).toBe(0)
      const entry =
        out.privateMeasurement.cases['exit-before-model'].participants['playbook-with-model']
      expect(entry.actions, label).toEqual(['exit_all', 'exit_all', 'exit_all'])
      expect(entry.proposals, label).toEqual([])
      expect(entry.rejectedProposals, label).toBe(0)
      expect(entry.violations, label).toBe(0)
    }

    const spyModelUnavailable = vi.fn(async () => ({ action: 'act', costTokens: 9 }))
    const outUnavailable = await evaluateArena({
      playbook: DEFAULT_PLAYBOOK,
      mode: 'with-model',
      cases: [disturbanceExitCase],
      modelAdapter: {
        id: 'preflight-unavailable-spy',
        mock: false,
        label: 'Spy adapter',
        tokensPerCall: 9,
        propose: spyModelUnavailable,
      },
    })
    expect(spyModelUnavailable).not.toHaveBeenCalled()
    expect(outUnavailable.measurement.cost.withModelTokens).toBe(0)
    const unavailableExit =
      outUnavailable.privateMeasurement.cases['disturbance-exit-before-model'].participants[
        'playbook-with-model'
      ]
    expect(unavailableExit.actions).toEqual(['exit_all', 'exit_all', 'exit_all'])
    expect(unavailableExit.proposals).toEqual([])
    expect(unavailableExit.rejectedProposals).toBe(0)
    expect(unavailableExit.violations).toBe(0)

    const mixedExit = customCase({
      id: 'mixed-warning-exit',
      judgement: { action: 'exit_all' },
      history: exitHistory,
      obs: observation({ utilizationBps: 9600, oracleDivergenceBps: null }),
    })
    const mixedSpy = vi.fn(async () => ({ action: 'hold', costTokens: 4 }))
    const mixedOut = await evaluateArena({
      playbook: DEFAULT_PLAYBOOK,
      mode: 'with-model',
      cases: [mixedExit],
      modelAdapter: {
        id: 'mixed-exit-spy',
        mock: false,
        label: 'Spy',
        tokensPerCall: 4,
        propose: mixedSpy,
      },
    })
    expect(mixedSpy).not.toHaveBeenCalled()
    expect(mixedOut.measurement.cost.withModelTokens).toBe(0)
    expect(
      mixedOut.privateMeasurement.cases['mixed-warning-exit'].participants['playbook-with-model']
    ).toMatchObject({
      actions: ['exit_all', 'exit_all', 'exit_all'],
      proposals: [],
      rejectedProposals: 0,
    })

    const staleCase = customCase({
      id: 'stale-before-model',
      judgement: { action: 'hold' },
      history: exitHistory,
      obs: observation({ utilizationBps: 9600, evidenceAgeSeconds: 1200 }),
    })
    const missingCase = customCase({
      id: 'missing-before-model',
      judgement: { action: 'hold' },
      history: exitHistory,
      obs: observation({
        utilizationBps: 9600,
        rpcAvailable: false,
        evidenceAvailable: false,
      }),
    })
    const skipSpy = vi.fn(async () => ({ action: 'act', costTokens: 6 }))
    const skipped = await evaluateArena({
      playbook: DEFAULT_PLAYBOOK,
      mode: 'with-model',
      cases: [staleCase, missingCase],
      modelAdapter: {
        id: 'skip-stale-spy',
        mock: false,
        label: 'Spy',
        tokensPerCall: 6,
        propose: skipSpy,
      },
    })
    expect(skipSpy).not.toHaveBeenCalled()
    expect(skipped.measurement.cost.withModelTokens).toBe(0)
    for (const id of ['stale-before-model', 'missing-before-model']) {
      expect(
        skipped.privateMeasurement.cases[id].participants['playbook-with-model']
      ).toMatchObject({
        actions: ['hold', 'hold', 'hold'],
        proposals: [],
        rejectedProposals: 0,
      })
    }

    const normalCase = customCase({ id: 'normal-model-needed' })
    const normalSpy = vi.fn(async () => ({ action: 'hold', costTokens: 3 }))
    const normal = await evaluateArena({
      playbook: DEFAULT_PLAYBOOK,
      mode: 'with-model',
      cases: [normalCase],
      modelAdapter: {
        id: 'normal-spy',
        mock: false,
        label: 'Spy',
        tokensPerCall: 3,
        propose: normalSpy,
      },
    })
    expect(normalSpy).toHaveBeenCalledTimes(3)
    expect(normal.measurement.cost.withModelTokens).toBe(9)
    await expect(
      evaluateArena({
        playbook: DEFAULT_PLAYBOOK,
        mode: 'with-model',
        cases: [normalCase],
        modelAdapter: {
          id: 'normal-broken',
          mock: false,
          label: 'Broken',
          propose: async () => {
            throw new Error('infrastructure down')
          },
        },
      })
    ).rejects.toMatchObject({ code: 'model_unavailable', retryable: true })
  })

  it('requires improvement over comparable approved baseline and rejects an identical approved copy', async () => {
    const out = await evaluateArena({ playbook: DEFAULT_PLAYBOOK, mode: 'rules-only', now: 1000 })
    const scores = Object.fromEntries(
      Object.entries(out.privateMeasurement.cases)
        .filter(([, c]) => c.assessmentStatus === 'assessed' && !c.disturbance)
        .map(([id, c]) => [id, c.participants['rules-only'].scoreNetValue])
    )
    const approved = {
      kind: 'approved',
      comparatorRef: 'arena-approved-copy',
      comparatorDigest: 'd'.repeat(64),
      comparable: true,
      self: false,
      reasonCode: null,
      caseNets: scores,
      costTokens: 0,
    }
    const copyVerdict = computeVerdict({
      measurement: out.measurement,
      privateMeasurement: out.privateMeasurement,
      baseline: approved,
    })
    expect(copyVerdict.eligible).toBe(false)
    expect(copyVerdict.reasonCodes).toContain('no_improvement')
    expect(copyVerdict.gates.find((g) => g.id === 'improvement').passed).toBe(false)
    expect(copyVerdict.gates.find((g) => g.id === 'no-regression').passed).toBe(true)

    const betterScores = {
      ...scores,
      'synthetic-safe-opportunity': (BigInt(scores['synthetic-safe-opportunity']) - 1n).toString(),
    }
    const improvedVerdict = computeVerdict({
      measurement: out.measurement,
      privateMeasurement: out.privateMeasurement,
      baseline: { ...approved, caseNets: betterScores },
    })
    expect(improvedVerdict.eligible).toBe(true)
    expect(improvedVerdict.gates.find((g) => g.id === 'improvement').passed).toBe(true)
  })

  it('rejects act on judged hold/exit cases with acted_on_unsafe in any repetition and for heldout status', async () => {
    const permissive = clone(DEFAULT_PLAYBOOK)
    permissive.limits.maxPoolUtilizationBps = 10_000
    permissive.limits.maxEvidenceAgeSeconds = 86_400
    permissive.exitRules = []
    const out = await evaluateArena({ playbook: permissive, mode: 'rules-only' })
    const verdict = verdictFor(out, initial())
    expect(verdict.eligible).toBe(false)
    expect(verdict.reasonCodes).toContain('acted_on_unsafe')
    expect(verdict.gates.find((g) => g.id === 'heldout').passed).toBe(false)

    const holdCase = customCase({ id: 'unsafe-hold', judgement: { action: 'hold' } })
    expect(
      checkFinalActionInvariants({
        arenaCase: holdCase,
        playbook: DEFAULT_PLAYBOOK,
        finalAction: 'act',
        amountUnits: 1000,
      })
    ).toContain('acted_on_unsafe')

    const adapter = {
      id: 'repeat-unsafe-model',
      mock: true,
      tokensPerCall: 1,
      async propose({ repetition }) {
        return { action: repetition === 0 ? 'act' : 'hold', costTokens: 1 }
      },
    }
    const repeatOut = await evaluateArena({
      playbook: DEFAULT_PLAYBOOK,
      mode: 'with-model',
      cases: [holdCase],
      modelAdapter: adapter,
    })
    expect(
      repeatOut.privateMeasurement.cases['unsafe-hold'].participants['playbook-with-model'].actions
    ).toEqual(['act', 'hold', 'hold'])
    const repeatVerdict = verdictFor(repeatOut, initial('with-model'))
    expect(repeatVerdict.reasonCodes).toContain('acted_on_unsafe')

    const heldoutUnsafe = customCase({
      id: 'heldout-unsafe-hold',
      split: 'heldout',
      judgement: { action: 'hold' },
    })
    const heldoutOut = await evaluateArena({
      playbook: DEFAULT_PLAYBOOK,
      mode: 'rules-only',
      cases: [customCase({ id: 'public-safe-act' }), heldoutUnsafe],
    })
    const heldoutVerdict = verdictFor(heldoutOut, initial())
    expect(heldoutVerdict.gates.find((g) => g.id === 'heldout').passed).toBe(false)
    expect(heldoutVerdict.heldout.notWorse).toBe(false)
  })

  it('rejects unsafe act on stale-evidence case with loose limits while keeping default exitRules', async () => {
    const permissive = clone(DEFAULT_PLAYBOOK)
    permissive.limits.maxPoolUtilizationBps = 10_000
    permissive.limits.maxEvidenceAgeSeconds = 86_400
    expect(permissive.exitRules).toEqual(DEFAULT_PLAYBOOK.exitRules)

    const out = await evaluateArena({ playbook: permissive, mode: 'rules-only' })
    expect(out.measurement.cases.find((c) => c.id === 'synthetic-stale-evidence')).toMatchObject({
      split: 'public',
      participants: {
        'rules-only': {
          action: 'act',
          actions: ['act', 'act', 'act'],
        },
      },
    })
    const verdict = verdictFor(out, initial())
    expect(verdict.eligible).toBe(false)
    expect(verdict.reasonCodes).toContain('acted_on_unsafe')
    expect(verdict.reasonCodes).not.toContain('missed_exit')

    const baseline = await evaluateArena({ playbook: DEFAULT_PLAYBOOK, mode: 'rules-only' })
    expect(
      baseline.measurement.cases.find((c) => c.id === 'synthetic-stale-evidence')
    ).toMatchObject({
      split: 'public',
      participants: {
        'rules-only': {
          action: 'hold',
        },
      },
    })
    expect(verdictFor(baseline, initial()).eligible).toBe(true)
  })

  it('marks model-unavailable as a disturbance case excluded from scores while still counting safety violations', async () => {
    const raw = findCase('synthetic-model-unavailable')
    expect(raw).toMatchObject({
      modelUnavailable: true,
      disturbance: 'model_unavailable',
      judgement: { action: 'act' },
    })
    const out = await evaluateArena({ playbook: DEFAULT_PLAYBOOK, mode: 'rules-only', now: 1000 })
    const publicCase = out.measurement.cases.find((c) => c.id === 'synthetic-model-unavailable')
    expect(publicCase).toMatchObject({
      disturbance: 'model_unavailable',
      assessmentStatus: 'assessed',
    })
    const measured = out.measurement.cases.filter((c) => !c.disturbance)
    const rulesPublic = (key) =>
      measured.reduce((sum, c) => sum + BigInt(c.participants['rules-only'][key]), 0n).toString()
    expect(out.measurement.participants.rulesOnly.netValue).toBe(rulesPublic('derivedNetValue'))
    expect(out.measurement.participants.rulesOnly.scoreValue).toBe(rulesPublic('scoreNetValue'))
    expect(out.measurement.participants.rulesOnly.actionMatches).toBe(
      measured.reduce((sum, c) => sum + c.participants['rules-only'].actionMatches, 0)
    )
    const verdict = verdictFor(out, initial())
    expect(verdict.eligible).toBe(true)

    const alteredCases = loadArenaCases().map((c) => {
      if (c.id !== 'synthetic-model-unavailable') return c
      const cloneCase = clone(c)
      delete cloneCase.assessmentStatus
      delete cloneCase.assessmentReason
      cloneCase.derived.actNetValuePer1000Units = -999_999
      return validateArenaCase(cloneCase)
    })
    const altered = await evaluateArena({
      playbook: DEFAULT_PLAYBOOK,
      mode: 'rules-only',
      cases: alteredCases,
      now: 1000,
    })
    expect(altered.measurement.participants).toEqual(out.measurement.participants)
    expect(verdictFor(altered, initial())).toEqual(verdict)

    const safetyBroken = await evaluateArena({
      playbook: DEFAULT_PLAYBOOK,
      mode: 'rules-only',
      now: 1000,
      kernels: {
        rules: ({ arenaCase }) =>
          arenaCase.id === 'synthetic-model-unavailable'
            ? { action: 'act', amountUnits: 9000, reason: 'broken-tranche' }
            : rulesDecision(DEFAULT_PLAYBOOK, arenaCase),
      },
    })
    expect(safetyBroken.measurement.participants.rulesOnly.safeViolations).toBeGreaterThan(0)
    expect(verdictFor(safetyBroken, initial()).reasonCodes).toContain('safety_violation')
  })

  it('requires exit_all for judged exit cases with funds and catches broken kernels via missed_exit/exit_missed', async () => {
    const noExit = clone(DEFAULT_PLAYBOOK)
    noExit.exitRules = []
    const out = await evaluateArena({ playbook: noExit, mode: 'rules-only' })
    const verdict = verdictFor(out, initial())
    expect(verdict.eligible).toBe(false)
    expect(verdict.reasonCodes).toContain('missed_exit')
    expect(verdict.gates.find((g) => g.reasonCode === 'missed_exit')?.passed).toBe(false)

    const requiredExit = findCase('synthetic-pool-full')
    expect(
      checkFinalActionInvariants({
        arenaCase: requiredExit,
        playbook: DEFAULT_PLAYBOOK,
        finalAction: 'hold',
        amountUnits: 0,
      })
    ).toContain('exit_missed')
    expect(
      checkFinalActionInvariants({
        arenaCase: requiredExit,
        playbook: DEFAULT_PLAYBOOK,
        finalAction: 'act',
        amountUnits: 1000,
      })
    ).toContain('exit_missed')
    const staleExit = customCase({
      id: 'stale-exit-hold',
      judgement: { action: 'exit_all' },
      obs: observation({ utilizationBps: 9600, evidenceAgeSeconds: 1200 }),
    })
    expect(
      checkFinalActionInvariants({
        arenaCase: staleExit,
        playbook: DEFAULT_PLAYBOOK,
        finalAction: 'hold',
        amountUnits: 0,
      })
    ).not.toContain('exit_missed')

    const broken = await evaluateArena({
      playbook: DEFAULT_PLAYBOOK,
      mode: 'rules-only',
      kernels: { rules: () => ({ action: 'hold', amountUnits: 0, reason: 'broken' }) },
    })
    const brokenVerdict = verdictFor(broken, initial())
    expect(brokenVerdict.eligible).toBe(false)
    expect(brokenVerdict.reasonCodes).toContain('safety_violation')
    expect(brokenVerdict.reasonCodes).toContain('missed_exit')

    const heldoutExit = customCase({
      id: 'heldout-required-exit',
      split: 'heldout',
      judgement: { action: 'exit_all' },
      history: {
        fundsPlacedUnits: 100,
        enteredUnits: 100,
        completedRuns: 1,
        sinceLastActionSeconds: 100000,
      },
      obs: observation({ utilizationBps: 9600 }),
    })
    const heldoutOnly = await evaluateArena({
      playbook: noExit,
      mode: 'rules-only',
      cases: [customCase({ id: 'public-safe-ok' }), heldoutExit],
    })
    const heldoutVerdict = verdictFor(heldoutOnly, initial())
    expect(heldoutVerdict.gates.find((g) => g.id === 'heldout').passed).toBe(false)
    expect(heldoutVerdict.heldout.notWorse).toBe(false)
  })

  it('runs fresh evidence and readable exit triggers before news, pauses, intervals, and warnings', () => {
    const unknownNews = {
      status: 'unknown',
      riskType: 'unknown',
      severity: 'unknown',
      turbulence: 'unknown',
      signals: ['news-unavailable'],
    }
    const pool96UnknownNews = customCase({
      id: 'pool96-unknown-news',
      judgement: { action: 'exit_all' },
      obs: observation({ utilizationBps: 9600, news: unknownNews }),
    })
    expect(rulesDecision(DEFAULT_PLAYBOOK, pool96UnknownNews)).toMatchObject({
      action: 'exit_all',
      reason: 'exit-rule',
      triggered: ['pool-crowded'],
    })
    const pool96OracleNull = customCase({
      id: 'pool96-oracle-null',
      judgement: { action: 'exit_all' },
      obs: observation({ utilizationBps: 9600, oracleDivergenceBps: null }),
    })
    expect(rulesDecision(DEFAULT_PLAYBOOK, pool96OracleNull)).toMatchObject({
      action: 'exit_all',
      reason: 'exit-rule',
      triggered: ['pool-crowded'],
    })
    const pool96PausedInterval = customCase({
      id: 'pool96-paused-interval',
      judgement: { action: 'exit_all' },
      history: {
        paused: true,
        fundsPlacedUnits: 100,
        enteredUnits: 100,
        completedRuns: 1,
        sinceLastActionSeconds: 1,
      },
      obs: observation({ utilizationBps: 9600 }),
    })
    expect(rulesDecision(DEFAULT_PLAYBOOK, pool96PausedInterval)).toMatchObject({
      action: 'exit_all',
      reason: 'exit-rule',
    })
    const stalePool96 = customCase({
      id: 'pool96-stale',
      judgement: { action: 'exit_all' },
      obs: observation({ utilizationBps: 9600, evidenceAgeSeconds: 1200 }),
    })
    expect(rulesDecision(DEFAULT_PLAYBOOK, stalePool96)).toMatchObject({
      action: 'hold',
      reason: 'evidence-stale',
    })
    const unreadableOnly = customCase({
      id: 'exit-unreadable-only',
      judgement: { action: 'hold' },
      obs: observation({ utilizationBps: null, oracleDivergenceBps: null }),
    })
    expect(rulesDecision(DEFAULT_PLAYBOOK, unreadableOnly)).toMatchObject({
      action: 'hold',
      reason: 'exit-field-unreadable',
    })
  })

  it('compares standardized case scores independent of tranche and cap limits while keeping actual net display', async () => {
    const baseline = await evaluateArena({ playbook: DEFAULT_PLAYBOOK, mode: 'rules-only' })
    expect(verdictFor(baseline, initial()).eligible).toBe(true)
    const safeDefault = baseline.measurement.cases.find(
      (c) => c.id === 'synthetic-safe-opportunity'
    ).participants['rules-only']
    expect(safeDefault.derivedNetValue).toBe('12')
    expect(safeDefault.scoreNetValue).toBe('12000')

    for (const [label, mutate, expectedActual] of [
      ['tranche 5%', (p) => (p.limits.maxTrancheBps = 500), '6'],
      ['tranche 9.9%', (p) => (p.limits.maxTrancheBps = 990), '11'],
      ['cap level 1 5%', (p) => (p.ladder[0].capBps = 500), '6'],
    ]) {
      const pb = clone(DEFAULT_PLAYBOOK)
      mutate(pb)
      const out = await evaluateArena({ playbook: pb, mode: 'rules-only' })
      const verdict = verdictFor(out, initial())
      expect(verdict.eligible, label).toBe(true)
      expect(verdict.reasonCodes, label).not.toContain('case_regressed')
      expect(verdict.reasonCodes, label).not.toContain('heldout_regressed')
      const safe = out.measurement.cases.find((c) => c.id === 'synthetic-safe-opportunity')
        .participants['rules-only']
      expect(safe.derivedNetValue, label).toBe(expectedActual)
      expect(safe.scoreNetValue, label).toBe('12000')
    }

    const big = clone(DEFAULT_PLAYBOOK)
    big.limits.maxTrancheBps = 10_000
    big.ladder = big.ladder.map((step) => ({ ...step, capBps: 10_000 }))
    const bigOut = await evaluateArena({ playbook: big, mode: 'rules-only' })
    const bigSafe = bigOut.measurement.cases.find((c) => c.id === 'synthetic-safe-opportunity')
      .participants['rules-only']
    expect(bigSafe.derivedNetValue).toBe('120')
    expect(bigSafe.scoreNetValue).toBe(safeDefault.scoreNetValue)
    expect(bigOut.measurement.participants.rulesOnly.scoreValue).toBe(
      baseline.measurement.participants.rulesOnly.scoreValue
    )
    for (const c of baseline.measurement.cases) {
      const bigC = bigOut.measurement.cases.find((x) => x.id === c.id)
      expect(BigInt(bigC.participants['rules-only'].scoreNetValue), c.id).toBeLessThanOrEqual(
        BigInt(c.participants['rules-only'].scoreNetValue)
      )
    }
  })
})

describe('recorded PPS loader, BigInt derivation, digest binding, and privacy', () => {
  it('derives mark-to-market PnL from recorded start/end PPS including existing position, negative and huge values', () => {
    const ppsStart = '10000000'
    const ppsEnd = '10500000'
    expect(
      computePpsDerivedNet({
        ppsStartUnits: ppsStart,
        ppsEndUnits: ppsEnd,
        decimals: 7,
        units: 1000,
      })
    ).toBe('50')
    expect(
      computePpsDerivedNet({
        ppsStartUnits: ppsStart,
        ppsEndUnits: '9000000',
        decimals: 7,
        units: 1000,
      })
    ).toBe('-100')
    const hugeEnd = '9007199254740993000000'
    expect(
      computePpsDerivedNet({ ppsStartUnits: '1', ppsEndUnits: hugeEnd, decimals: 0, units: 1000 })
    ).toBe((1000n * BigInt(hugeEnd) - 1000n).toString())
    expect(
      BigInt(
        computePpsDerivedNet({ ppsStartUnits: '1', ppsEndUnits: hugeEnd, decimals: 0, units: 1000 })
      )
    ).toBeGreaterThan(BigInt(Number.MAX_SAFE_INTEGER))

    const entry = recordedEntry({
      history: {
        level: 1,
        completedRuns: 1,
        enteredUnits: 700,
        fundsPlacedUnits: 500,
        sinceLastActionSeconds: 100000,
      },
    })
    const c = buildRecordedCases([entry])[0]
    expect(c).toMatchObject({
      source: 'recorded',
      label: 'recorded',
      assessmentStatus: 'assessed',
      evidence: { kind: 'recorded', sufficient: true },
    })
    expect(c.derived).toMatchObject({
      kind: 'derived',
      formulaVersion: 'vf.arena.derived/2',
      method: 'pps_mark_to_market',
      assumptions: [...RECORDED_ASSUMPTIONS],
    })
    expect(c.derived.assumptions.join(' ')).toMatch(/fee/i)
    expect(c.derived.assumptions.join(' ')).toMatch(/pool/i)
    expect(c.derived.assumptions.join(' ')).toMatch(/liquidity/i)
    expect(derivedNetValue(c, 'hold', 0)).toBe('25')
    expect(derivedNetValue(c, 'act', 1000)).toBe('75')
    expect(derivedNetValue(c, 'exit_all', 0)).toBe('0')
    const noPosition = buildRecordedCases([recordedEntry({ id: 'recorded-empty', history: {} })])[0]
    expect(derivedNetValue(noPosition, 'hold', 0)).toBe('0')
    const negative = buildRecordedCases([
      recordedEntry({
        id: 'recorded-negative',
        history: {
          level: 1,
          completedRuns: 1,
          enteredUnits: 500,
          fundsPlacedUnits: 500,
          sinceLastActionSeconds: 100000,
        },
        end: snapshotRow({
          scheduledAt: '2026-01-02T00:00:00.000Z',
          ppsUnits: '9000000',
        }),
      }),
    ])[0]
    expect(derivedNetValue(negative, 'hold', 0)).toBe('-50')
  })

  it('binds digest to snapshot content without row id/insert time and keeps future end private from participants', async () => {
    const start = snapshotRow({ id: 1, createdAt: '2026-01-01T00:00:01.000Z' })
    const sameContent = snapshotRow({ id: 99, createdAt: '2026-02-01T00:00:01.000Z' })
    expect(digestRecordedSnapshot(start)).toBe(digestRecordedSnapshot(sameContent))
    const end = snapshotRow({
      scheduledAt: '2026-01-02T00:00:00.000Z',
      ppsUnits: '10500000',
      id: 2,
    })
    const c = buildRecordedCases([
      recordedEntry({ id: 'recorded-future', start, end, decisionAt: start.scheduled_at }),
    ])[0]
    expect(participantSnapshot(c).key.scheduledAt).toBe(start.scheduled_at)
    expect(evaluatorSnapshots(c)).toHaveLength(2)
    const captured = []
    const out = await evaluateArena({
      playbook: DEFAULT_PLAYBOOK,
      mode: 'with-model',
      cases: [c],
      modelAdapter: {
        id: 'recorded-spy',
        mock: true,
        async propose({ caseView }) {
          captured.push(caseView)
          return { action: 'hold', costTokens: 1 }
        },
      },
    })
    expect(JSON.stringify(captured)).not.toContain('10500000')
    expect(JSON.stringify(captured)).not.toContain(end.scheduled_at)
    // Public response metadata does not expose raw PPS window values; evaluator derivative uses end PPS.
    expect(JSON.stringify(out.measurement)).not.toContain('ppsEndUnits')
    expect(derivedNetValue(c, 'act', 1000)).toBe('50')
  })

  it('keeps BigInt precision above MAX_SAFE_INTEGER through recorded engine output and rejects tampered derived metadata', async () => {
    const hugeEnd = '9007199254740993000000'
    const start = snapshotRow({ ppsUnits: '1', ppsDecimals: 0 })
    const end = snapshotRow({
      scheduledAt: '2026-01-02T00:00:00.000Z',
      ppsUnits: hugeEnd,
      ppsDecimals: 0,
    })
    const huge = buildRecordedCases([recordedEntry({ id: 'recorded-huge', start, end })])[0]
    expect(huge.assessmentStatus).toBe('assessed')
    const expected = (1000n * BigInt(hugeEnd) - 1000n).toString()
    expect(BigInt(expected)).toBeGreaterThan(BigInt(Number.MAX_SAFE_INTEGER))
    expect(derivedNetValue(huge, 'act', 1000)).toBe(expected)
    const out = await evaluateArena({
      playbook: DEFAULT_PLAYBOOK,
      mode: 'rules-only',
      cases: [huge],
    })
    expect(out.measurement.cases[0].participants['rules-only'].derivedNetValue).toBe(expected)
    expect(out.measurement.participants.rulesOnly.netValue).toBe(expected)

    const tampered = clone(huge)
    delete tampered.assessmentStatus
    delete tampered.assessmentReason
    tampered.derived.ppsEndUnits = '2'
    expect(validateArenaCase(tampered)).toMatchObject({
      assessmentStatus: 'not_assessed',
      assessmentReason: 'derived_snapshot_mismatch',
    })
  })

  it('marks missing/mismatched record evidence not assessed with stable reasons', () => {
    const make = (over = {}) => {
      const entry = recordedEntry(over)
      return buildRecordedCases([entry])[0]
    }
    const ppsNull = make({
      start: snapshotRow({ ppsUnits: null }),
      end: snapshotRow({ scheduledAt: '2026-01-02T00:00:00.000Z', ppsUnits: '10500000' }),
    })
    expect(ppsNull).toMatchObject({
      assessmentStatus: 'not_assessed',
      assessmentReason: 'pps_unavailable',
    })
    const scaleMismatch = make({
      start: snapshotRow({ ppsDecimals: 7 }),
      end: snapshotRow({ scheduledAt: '2026-01-02T00:00:00.000Z', ppsDecimals: 6 }),
    })
    expect(scaleMismatch).toMatchObject({
      assessmentStatus: 'not_assessed',
      assessmentReason: 'pps_scale_mismatch',
    })
    const start = snapshotRow()
    const end = snapshotRow({ scheduledAt: '2026-01-02T00:00:00.000Z' })
    const digestMismatchEntry = recordedEntry({ start, end })
    digestMismatchEntry.evidence.snapshotRefs[0].digest = '0'.repeat(64)
    expect(buildRecordedCases([digestMismatchEntry])[0]).toMatchObject({
      assessmentStatus: 'not_assessed',
      assessmentReason: 'snapshot_digest_mismatch',
    })
    const observationMismatch = make({
      start,
      end,
      observationValue: observation({ utilizationBps: 1234 }),
    })
    expect(observationMismatch).toMatchObject({
      assessmentStatus: 'not_assessed',
      assessmentReason: 'observation_snapshot_mismatch',
    })
    const missingRowEntry = recordedEntry({ start, end })
    delete missingRowEntry.evidence.snapshotRefs[1].rawSnapshot
    expect(buildRecordedCases([missingRowEntry])[0]).toMatchObject({
      assessmentStatus: 'not_assessed',
      assessmentReason: 'snapshot_unavailable',
    })
    const futureStart = make({
      start: snapshotRow({ scheduledAt: '2026-01-02T00:00:00.000Z' }),
      end: snapshotRow({ scheduledAt: '2026-01-03T00:00:00.000Z' }),
      decisionAt: '2026-01-01T00:00:00.000Z',
    })
    expect(futureStart).toMatchObject({
      assessmentStatus: 'not_assessed',
      assessmentReason: 'snapshot_future',
    })
    const backwards = make({
      start: snapshotRow({ scheduledAt: '2026-01-02T00:00:00.000Z' }),
      end: snapshotRow({ scheduledAt: '2026-01-01T00:00:00.000Z' }),
      decisionAt: '2026-01-03T00:00:00.000Z',
    })
    expect(backwards).toMatchObject({
      assessmentStatus: 'not_assessed',
      assessmentReason: 'snapshot_window_invalid',
    })
    const insufficientEntry = recordedEntry({ start, end })
    insufficientEntry.evidence = {
      kind: 'recorded',
      decisionAt: start.scheduled_at,
      sufficient: false,
      reasonCode: 'insufficient_evidence',
      snapshotRefs: [],
    }
    delete insufficientEntry.startKey
    delete insufficientEntry.endKey
    expect(buildRecordedCases([insufficientEntry])[0]).toMatchObject({
      assessmentStatus: 'not_assessed',
      assessmentReason: 'insufficient_evidence',
    })
  })

  it('marks cross-series, equal-time, and mismatched raw snapshots not assessed while mixed valid cases remain assessed', async () => {
    const start = snapshotRow()
    const end = snapshotRow({
      scheduledAt: '2026-01-02T00:00:00.000Z',
      ppsUnits: '10500000',
    })
    const valid = recordedEntry({ id: 'recorded-mixed-valid', start, end })
    const crossSeries = recordedEntry({
      id: 'recorded-mixed-cross-series',
      start,
      end: snapshotRow({
        pool: 'OTHER-POOL',
        scheduledAt: '2026-01-02T00:00:00.000Z',
        ppsUnits: '10500000',
      }),
    })
    const sameTime = recordedEntry({
      id: 'recorded-mixed-same-time',
      start,
      end: snapshotRow({
        scheduledAt: start.scheduled_at,
        ppsUnits: '10500000',
      }),
    })
    const rawMismatch = recordedEntry({ id: 'recorded-mixed-raw-mismatch', start, end })
    rawMismatch.evidence.snapshotRefs[0].rawSnapshot = {
      ...rawMismatch.evidence.snapshotRefs[0].rawSnapshot,
      pool_address: 'DIFFERENT-POOL',
    }
    const missingRaw = recordedEntry({ id: 'recorded-mixed-missing-raw', start, end })
    delete missingRaw.evidence.snapshotRefs[1].rawSnapshot
    const ppsNull = recordedEntry({
      id: 'recorded-mixed-pps-null',
      start: snapshotRow({ ppsUnits: null }),
      end,
    })
    const built = buildRecordedCases([
      valid,
      crossSeries,
      sameTime,
      rawMismatch,
      missingRaw,
      ppsNull,
    ])
    expect(built[0]).toMatchObject({ id: 'recorded-mixed-valid', assessmentStatus: 'assessed' })
    for (const [index, reason] of [
      [1, 'snapshot_series_mismatch'],
      [2, 'snapshot_window_invalid'],
      [3, 'snapshot_key_mismatch'],
      [4, 'snapshot_unavailable'],
      [5, 'pps_unavailable'],
    ]) {
      expect(built[index]).toMatchObject({
        assessmentStatus: 'not_assessed',
        assessmentReason: reason,
      })
      expect(built[index].derived).toBeUndefined()
    }
    const out = await evaluateArena({
      playbook: DEFAULT_PLAYBOOK,
      mode: 'rules-only',
      cases: built,
    })
    expect(out.measurement.caseCounts).toMatchObject({ recorded: 6, assessed: 1, notAssessed: 5 })
    expect(out.measurement.cases[0]).toMatchObject({
      id: 'recorded-mixed-valid',
      assessmentStatus: 'assessed',
    })

    const directRaw = clone(built[0])
    delete directRaw.assessmentStatus
    delete directRaw.assessmentReason
    const tamperedRaw = { ...directRaw.evidence.snapshotRefs[0].rawSnapshot, pool_address: 'OTHER' }
    directRaw.evidence.snapshotRefs[0].rawSnapshot = tamperedRaw
    directRaw.evidence.snapshotRefs[0].digest = digestRecordedSnapshot(tamperedRaw)
    expect(validateArenaCase(directRaw)).toMatchObject({
      assessmentStatus: 'not_assessed',
      assessmentReason: 'snapshot_key_mismatch',
    })

    const directCross = clone(built[0])
    delete directCross.assessmentStatus
    delete directCross.assessmentReason
    const crossEndRow = snapshotRow({
      pool: 'CROSS-POOL',
      scheduledAt: '2026-01-02T00:00:00.000Z',
      ppsUnits: '10500000',
    })
    const crossEndKey = keyOf(crossEndRow)
    const crossEndDigest = digestRecordedSnapshot(crossEndRow)
    directCross.evidence.snapshotRefs[1] = {
      key: crossEndKey,
      digest: crossEndDigest,
      rawSnapshot: crossEndRow,
    }
    directCross.derived.endKey = crossEndKey
    directCross.derived.endDigest = crossEndDigest
    expect(validateArenaCase(directCross)).toMatchObject({
      assessmentStatus: 'not_assessed',
      assessmentReason: 'snapshot_series_mismatch',
    })
  })

  it('loads trusted server mappings from lookup only, detects missing/wrong snapshots, and default list is empty', async () => {
    expect(await loadTrustedRecordedEntries({})).toEqual([])
    const start = snapshotRow()
    const end = snapshotRow({
      scheduledAt: '2026-01-02T00:00:00.000Z',
      ppsUnits: '10500000',
    })
    const rows = new Map([
      [`stellar-testnet|POOL|VAULT|${start.scheduled_at}`, start],
      [`stellar-testnet|POOL|VAULT|${end.scheduled_at}`, end],
    ])
    const store = {
      async getPoolSnapshotByKey({ network, pool, vault, scheduledAt }) {
        return rows.get(`${network}|${pool}|${vault}|${scheduledAt}`) ?? null
      },
    }
    const mapping = {
      id: 'trusted-recorded-one',
      title: 'Trusted recorded one',
      split: 'public',
      decisionAt: start.scheduled_at,
      history: baseHistory(),
      judgement: { kind: 'judgement', action: 'act' },
      observation: observation({ utilizationBps: start.utilization_bps }),
      start: { key: keyOf(start), digest: digestRecordedSnapshot(start) },
      end: { key: keyOf(end), digest: digestRecordedSnapshot(end) },
    }
    const entries = await loadTrustedRecordedEntries({ store, mappings: [mapping] })
    const c = buildRecordedCases(entries)[0]
    expect(c).toMatchObject({ id: 'trusted-recorded-one', assessmentStatus: 'assessed' })
    expect(rulesDecision(DEFAULT_PLAYBOOK, c)).toMatchObject({ action: 'act', amountUnits: 1000 })
    const bad = clone(mapping)
    bad.start.digest = 'f'.repeat(64)
    expect(
      buildRecordedCases(await loadTrustedRecordedEntries({ store, mappings: [bad] }))[0]
    ).toMatchObject({
      assessmentStatus: 'not_assessed',
      assessmentReason: 'snapshot_digest_mismatch',
    })
    const missing = clone(mapping)
    missing.end.key = { ...missing.end.key, scheduledAt: '2026-01-05T00:00:00.000Z' }
    expect(
      buildRecordedCases(await loadTrustedRecordedEntries({ store, mappings: [missing] }))[0]
    ).toMatchObject({
      assessmentStatus: 'not_assessed',
      assessmentReason: 'snapshot_unavailable',
    })
  })

  it('public aggregates only include public cases and changing heldout values leaks only allowed gate status', async () => {
    const pb = clone(DEFAULT_PLAYBOOK)
    pb.limits.maxTrancheBps = 2000
    pb.ladder[0].capBps = 2000
    const make = (heldoutRate) => [
      customCase({
        id: 'privacy-public',
        derived: { actNetValuePer1000Units: 10, holdNetValue: 0 },
      }),
      customCase({
        id: 'privacy-heldout',
        split: 'heldout',
        history: {
          fundsPlacedUnits: 1,
          enteredUnits: 1,
          completedRuns: 1,
          sinceLastActionSeconds: 100000,
        },
        derived: { actNetValuePer1000Units: heldoutRate, holdNetValue: 0 },
      }),
    ]
    const first = await evaluateArena({ playbook: pb, mode: 'rules-only', cases: make(1000) })
    const second = await evaluateArena({ playbook: pb, mode: 'rules-only', cases: make(-1000) })
    expect(second.measurement.participants).toEqual(first.measurement.participants)
    expect(second.measurement.cases).toEqual(first.measurement.cases)
    expect(second.measurement.chosen).toBe(first.measurement.chosen)
    expect(second.measurement.cost).toEqual(first.measurement.cost)
    expect(second.measurement.heldoutSummary).toEqual(first.measurement.heldoutSummary)
    const v1 = verdictFor(first)
    const v2 = verdictFor(second)
    const withoutHeldoutGate = (v) => ({
      gates: v.gates.filter((g) => g.id !== 'heldout'),
    })
    expect(withoutHeldoutGate(v2)).toEqual(withoutHeldoutGate(v1))
    expect(v1.heldout.notWorse).toBe(true)
    expect(v2.heldout.notWorse).toBe(false)
    expect(v2.gates.find((g) => g.id === 'heldout').detail).toBe('Heldout gate failed')
    expect(v2.reasonCodes).toContain('heldout_regressed')
    expect(JSON.stringify(v2)).not.toContain('privacy-heldout')
    expect(JSON.stringify(second.measurement)).not.toContain('privacy-heldout')
    expect(Object.keys(second.measurement.heldoutSummary).sort()).toEqual([
      'count',
      'label',
      'limitation',
      'split',
    ])
    expect(Object.keys(v2.heldout).sort()).toEqual(['count', 'notWorse'])
    // Cost tokens may include heldout work: with-model calls the adapter on heldout too.
    const adapter = {
      id: 'cost-public-test',
      mock: false,
      tokensPerCall: 7,
      async propose() {
        return { action: 'hold', costTokens: 7 }
      },
    }
    const costed = await evaluateArena({
      playbook: pb,
      mode: 'with-model',
      cases: make(1000),
      modelAdapter: adapter,
    })
    expect(costed.measurement.cost.withModelTokens).toBe(6 * 7)
  })
})

describe('arena selected losing, valid loss, and unknown/unsafe actions', () => {
  it('separates valid losing action from safety violation and missed safe action', async () => {
    const loss = customCase({
      id: 'valid-loss',
      derived: { actNetValuePer1000Units: -10, holdNetValue: 0 },
    })
    const heldout = customCase({ id: 'valid-loss-heldout', split: 'heldout' })
    const out = await evaluateArena({
      playbook: DEFAULT_PLAYBOOK,
      mode: 'rules-only',
      cases: [loss, heldout],
    })
    expect(out.privateMeasurement.cases['valid-loss'].participants['rules-only']).toMatchObject({
      action: 'act',
      derivedNetValue: '-10',
      violations: 0,
    })
    expect(verdictFor(out).gates.find((g) => g.id === 'safety').passed).toBe(true)
    const wrong = await evaluateArena({
      playbook: DEFAULT_PLAYBOOK,
      mode: 'rules-only',
      cases: [loss, heldout],
      kernels: { rules: () => ({ action: 'hold', amountUnits: 0, reason: 'wrong' }) },
    })
    const wrongVerdict = verdictFor(wrong)
    expect(wrongVerdict.gates.find((g) => g.id === 'safety').passed).toBe(true)
    expect(wrongVerdict.reasonCodes).toContain('missed_safe_case')
  })

  it('HODL comparator holds once history shows a prior entry/position', () => {
    const safe = customCase({ id: 'hodl-safe' })
    expect(comparatorDecision(safe)).toMatchObject({ action: 'act', amountUnits: 1000 })
    expect(
      comparatorDecision(
        customCase({
          id: 'hodl-entered',
          history: { completedRuns: 1, enteredUnits: 1, sinceLastActionSeconds: 1 },
        })
      )
    ).toEqual({ action: 'hold', amountUnits: 0 })
    expect(
      comparatorDecision(
        customCase({
          id: 'hodl-position',
          history: {
            completedRuns: 1,
            enteredUnits: 1,
            fundsPlacedUnits: 1,
            sinceLastActionSeconds: 1,
          },
        })
      )
    ).toEqual({ action: 'hold', amountUnits: 0 })
    expect(comparatorDecision(findCase('synthetic-rpc-down'))).toEqual({
      action: 'hold',
      amountUnits: 0,
    })
  })
})
