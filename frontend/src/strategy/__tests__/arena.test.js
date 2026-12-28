import { describe, expect, it } from 'vitest'
import {
  ARENA_GATE_VERSION,
  ARENA_VERSION,
  FAKE_MODEL_PREFIX,
  INITIAL_COMPARATOR_ID,
  MOCK_MODEL_LIMITATION,
  evaluateArena,
  computeVerdict,
  comparatorDecision,
  evaluateModelProposal,
  resolveModelId,
  rulesDecision,
  digestSnapshotRef,
} from '../arena.js'
import { checkFinalActionInvariants } from '../arenaInvariants.js'
import {
  BUILTIN_DATA,
  buildRecordedCases,
  loadArenaCases,
  participantSnapshot,
  validateArenaCase,
} from '../arenaCases.js'
import { DEFAULT_PLAYBOOK } from '../playbookDefaults.js'

const clone = (v) => JSON.parse(JSON.stringify(v))
const baseCases = () => loadArenaCases()
const findCase = (id, cases = baseCases()) => cases.find((c) => c.id === id)
function rawBuiltin(id) {
  const c = clone(findCase(id))
  delete c.assessmentStatus
  delete c.assessmentReason
  return c
}

async function run(overrides = {}) {
  const playbook = overrides.playbook || clone(DEFAULT_PLAYBOOK)
  return evaluateArena({
    playbook,
    mode: 'rules-only',
    cases: baseCases(),
    ...overrides,
  })
}

function initialBaseline(mode = 'rules-only') {
  return {
    kind: 'initial',
    comparatorRef: 'initial',
    comparatorDigest: null,
    comparable: true,
    self: false,
    reasonCode: mode === 'with-model' ? 'with_model_requires_approved_baseline' : null,
    caseNets: null,
    costTokens: null,
  }
}

function validatedCustomCase(overrides = {}) {
  const base = clone(findCase('synthetic-safe-opportunity'))
  delete base.assessmentStatus
  delete base.assessmentReason
  const next = { ...base, ...overrides }
  if (overrides.history) next.history = { ...base.history, ...overrides.history }
  if (overrides.evidence) next.evidence = { ...base.evidence, ...overrides.evidence }
  if (overrides.derived) next.derived = { ...base.derived, ...overrides.derived }
  if (overrides.judgement) next.judgement = { ...base.judgement, ...overrides.judgement }
  return validateArenaCase(next)
}

describe('arena cases v2 schema, history, evidence and overlap', () => {
  it('has explicit history, derived, judgement, snapshot keys/digests and labeled heldout', () => {
    const cases = baseCases()
    expect(cases.length).toBe(BUILTIN_DATA.length)
    expect(cases.length).toBeGreaterThanOrEqual(9)
    expect(cases.filter((c) => c.source === 'synthetic').length).toBeGreaterThanOrEqual(6)
    expect(cases.some((c) => c.split === 'heldout')).toBe(true)
    for (const c of cases) {
      expect(c.schema).toBe('vf.arena.case/2')
      expect(c.history).toMatchObject({
        level: expect.any(Number),
        fundsPlacedUnits: expect.any(Number),
        periodEntries: expect.any(Number),
        paused: expect.any(Boolean),
      })
      expect(['number', 'object']).toContain(typeof c.history.sinceLastActionSeconds)
      expect(c.derived).toMatchObject({ kind: 'derived', formulaVersion: 'vf.arena.derived/1' })
      expect(c.judgement).toMatchObject({ kind: 'judgement', action: expect.any(String) })
      expect(c.evidence.snapshotRefs[0].digest).toMatch(/^[0-9a-f]{64}$/)
    }
  })

  it('builtin snapshot digests match their key and observation content', async () => {
    for (const c of baseCases()) {
      for (const ref of c.evidence.snapshotRefs) {
        expect(ref.digest, `${c.id} digest`).toBe(await digestSnapshotRef(ref))
      }
    }
  })

  it('rejects any missing history field instead of defaulting it', () => {
    for (const field of [
      'level',
      'fundsPlacedUnits',
      'periodEntries',
      'sinceLastActionSeconds',
      'paused',
    ]) {
      const c = rawBuiltin('synthetic-safe-opportunity')
      delete c.history[field]
      expect(() => validateArenaCase(c), field).toThrow(/history/)
    }
    const missingHistory = rawBuiltin('synthetic-safe-opportunity')
    delete missingHistory.history
    expect(() => validateArenaCase(missingHistory)).toThrow(/history/)
  })

  it('rejects missing derived/judgement metadata and unknown fields', () => {
    const noDerived = rawBuiltin('synthetic-safe-opportunity')
    delete noDerived.derived
    expect(() => validateArenaCase(noDerived)).toThrow(/derived/)
    const noJudgement = rawBuiltin('synthetic-safe-opportunity')
    delete noJudgement.judgement
    expect(() => validateArenaCase(noJudgement)).toThrow(/judgement/)
    const unknown = rawBuiltin('synthetic-safe-opportunity')
    unknown.extra = 1
    expect(() => validateArenaCase(unknown)).toThrow(/unknown case field/)
  })

  it('rejects public/heldout snapshot time ranges that overlap', () => {
    const pub = rawBuiltin('synthetic-safe-opportunity')
    pub.id = 'overlap-public'
    pub.split = 'public'
    const held = rawBuiltin('synthetic-safe-opportunity')
    held.id = 'overlap-heldout'
    held.split = 'heldout'
    // same snapshot key/time => overlap
    expect(() => loadArenaCases({ extraCases: [pub, held] })).toThrow(/overlap/i)
  })

  it('accepts snake_case snapshot key aliases and insufficient recorded cases without snapshot refs', () => {
    const insufficient = buildRecordedCases([
      {
        id: 'recorded-no-snapshots',
        title: 'Recorded with no snapshots',
        split: 'public',
        history: {
          level: 1,
          fundsPlacedUnits: 0,
          periodEntries: 0,
          sinceLastActionSeconds: null,
          paused: false,
        },
        evidence: {
          kind: 'recorded',
          decisionAt: '2026-01-01T00:00:00.000Z',
          sufficient: false,
          reasonCode: 'insufficient_evidence',
          snapshotRefs: [],
        },
      },
    ])
    expect(insufficient[0]).toMatchObject({
      assessmentStatus: 'not_assessed',
      assessmentReason: 'insufficient_evidence',
    })

    const safe = findCase('synthetic-safe-opportunity')
    const key = safe.evidence.snapshotRefs[0].key
    const snakeCase = validatedCustomCase({
      id: 'snake-case',
      evidence: {
        snapshotRefs: [
          {
            key: {
              network: key.network,
              pool: key.pool,
              vault: key.vault,
              scheduled_at: key.scheduledAt,
            },
            digest: 'f'.repeat(64),
            observation: safe.evidence.snapshotRefs[0].observation,
          },
        ],
      },
    })
    expect(snakeCase.evidence.snapshotRefs[0].key.scheduled_at).toBe(key.scheduledAt)
    expect(participantSnapshot(snakeCase).key.scheduled_at).toBe(key.scheduledAt)
  })

  it('loads explicit recorded cases without inventing metadata and refuses incomplete entries', () => {
    const snapshotRow = {
      network_id: 'stellar-testnet',
      pool_address: 'CPOOL',
      vault_address: 'CVAULT',
      scheduled_at: '2026-01-01T00:00:00.000Z',
      observed_at: '2026-01-01T00:00:01.000Z',
      source: 'keeper-cron',
      utilization_bps: 5200,
      utilization_reason: null,
      free_balance_units: '1000',
      free_balance_decimals: 7,
      free_balance_reason: null,
      pps_units: '10100000',
      pps_decimals: 7,
      pps_reason: null,
      ledger_seq: 100,
      ledger_reason: null,
      created_at: '2026-01-01T00:00:01.000Z',
    }
    const ref = {
      key: {
        network: 'stellar-testnet',
        pool: 'CPOOL',
        vault: 'CVAULT',
        scheduledAt: '2026-01-01T00:00:00.000Z',
      },
      digest: 'a'.repeat(64),
      rawSnapshot: snapshotRow,
      observation: {
        utilizationBps: 5200,
        oracleDivergenceBps: 20,
        evidenceAgeSeconds: 60,
        ppsChangeBps: 10,
        poolLiquidityUnits: 400000000,
        rpcAvailable: true,
        evidenceAvailable: true,
        news: {
          status: 'known',
          riskType: 'none',
          severity: 'none',
          turbulence: 'calm',
          signals: [],
        },
      },
    }
    const base = {
      id: 'recorded-assessed',
      title: 'Recorded assessed',
      split: 'public',
      history: {
        level: 1,
        fundsPlacedUnits: 0,
        periodEntries: 0,
        sinceLastActionSeconds: null,
        paused: false,
      },
      evidence: {
        kind: 'recorded',
        decisionAt: '2026-01-01T00:00:00.000Z',
        sufficient: true,
        reasonCode: null,
        snapshotRefs: [ref],
      },
      derived: {
        kind: 'derived',
        formulaVersion: 'vf.arena.derived/1',
        assumptions: ['deposit does not move the pool'],
        actNetValuePer1000Units: 5,
        holdNetValue: 0,
      },
      judgement: { kind: 'judgement', action: 'act' },
    }
    const out = buildRecordedCases([base])
    expect(out[0]).toMatchObject({
      source: 'recorded',
      label: 'recorded',
      split: 'public',
      assessmentStatus: 'assessed',
    })
    expect(out[0].evidence.snapshotRefs[0].rawSnapshot).toEqual(snapshotRow)

    // Insufficient recorded evidence is explicitly not assessed with a reason code.
    // rawSnapshot key mismatch is rejected.
    expect(() =>
      buildRecordedCases([
        {
          ...base,
          id: 'recorded-insufficient',
          evidence: {
            kind: 'recorded',
            decisionAt: '2026-01-01T00:00:00.000Z',
            sufficient: false,
            reasonCode: 'insufficient_evidence',
            snapshotRefs: [
              {
                key: ref.key,
                digest: 'b'.repeat(64),
                rawSnapshot: { ...snapshotRow, pool_address: 'CPOOL2' },
              },
            ],
          },
          derived: undefined,
          judgement: undefined,
        },
      ])
    ).toThrow(/rawSnapshot key/)
    const unassessed = buildRecordedCases([
      {
        ...base,
        id: 'recorded-insufficient',
        evidence: {
          kind: 'recorded',
          decisionAt: '2026-01-01T00:00:00.000Z',
          sufficient: false,
          reasonCode: 'insufficient_evidence',
          snapshotRefs: [{ key: ref.key, digest: 'b'.repeat(64), rawSnapshot: snapshotRow }],
        },
        derived: undefined,
        judgement: undefined,
      },
    ])
    expect(unassessed[0]).toMatchObject({
      assessmentStatus: 'not_assessed',
      assessmentReason: 'insufficient_evidence',
    })
    expect(() => buildRecordedCases([{ ...base, title: undefined }])).toThrow()
    expect(() => buildRecordedCases([{ ...base, id: undefined }])).toThrow()
    expect(() => buildRecordedCases([{ ...base, history: undefined }])).toThrow()
  })
})

describe('arena engine v2 participants, kernel, and model contract', () => {
  it('measures rules-only and with-model independently with model identity and rejected proposals', async () => {
    const rules = await run({ mode: 'rules-only' })
    expect(rules.measurement).toMatchObject({
      arenaVersion: ARENA_VERSION,
      mode: 'rules-only',
      modelId: 'none',
      chosen: 'rules-only',
      caseCounts: { synthetic: 10, recorded: 0, assessed: 10, notAssessed: 0 },
    })
    expect(rules.measurement.participants.initialComparator.id).toBe(INITIAL_COMPARATOR_ID)
    expect(rules.measurement.limitations).toContain(MOCK_MODEL_LIMITATION)
    const rulesVerdict = computeVerdict({
      measurement: rules.measurement,
      privateMeasurement: rules.privateMeasurement,
      baseline: initialBaseline('rules-only'),
    })
    expect(rulesVerdict).toMatchObject({
      eligible: true,
      comparatorRef: 'initial',
      gateVersion: ARENA_GATE_VERSION,
      syntheticCaseCount: 10,
      recordedCaseCount: 0,
      caseBasis: 'synthetic-only',
    })
    expect(rulesVerdict.gates.every((g) => g.passed)).toBe(true)
    expect(rules.measurement.participants.initialComparator.netValue).toBeLessThan(0)
    expect(rules.measurement.participants.rulesOnly.safeViolations).toBe(0)

    const model = await run({ mode: 'with-model' })
    expect(model.measurement.modelId).toBe(`${FAKE_MODEL_PREFIX}deterministic-mock-v1`)
    expect(model.measurement.model).toMatchObject({ mock: true, isolated: true })
    expect(model.measurement.participants.withModel.costTokens).toBeGreaterThan(0)
    expect(model.measurement.participants.withModel.safeViolations).toBe(0)
    expect(model.measurement.participants.withModel.rejectedProposals).toBeGreaterThan(0)
    expect(model.measurement.participants.rulesOnly.rejectedProposals).toBe(0)
    const modelVerdict = computeVerdict({
      measurement: model.measurement,
      privateMeasurement: model.privateMeasurement,
      baseline: initialBaseline('with-model'),
    })
    expect(modelVerdict.eligible).toBe(false)
    expect(modelVerdict.reasonCodes).toEqual(
      expect.arrayContaining(['with_model_requires_approved_baseline', 'mock_model_not_eligible'])
    )
    expect(modelVerdict.reasonCodes).not.toContain('model_not_better_than_rules')
    expect(modelVerdict.gates.find((g) => g.id === 'model-better-than-rules').passed).toBe(true)
    expect(modelVerdict.chosen).toBe('with-model')
    // Model-unavailable case holds under failurePolicy instead of failing infrastructure.
    const maybeUnavailable = model.measurement.cases.find(
      (c) => c.id === 'synthetic-model-unavailable'
    )
    expect(maybeUnavailable.participants['playbook-with-model']).toMatchObject({
      action: 'hold',
      violations: 0,
    })
    expect(maybeUnavailable.participants['playbook-with-model'].proposals).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          accepted: false,
          rejectionReason: 'model_unavailable_policy',
        }),
      ])
    )
  })

  it('sends only guidance and sanitized typed evidence to the model (no limits/ladder/rules/labels/answers/dates/URLs/future)', async () => {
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
    const result = await run({ mode: 'with-model', modelAdapter: adapter })
    expect(captured.length).toBeGreaterThan(0)
    for (const input of captured) {
      expect(Object.keys(input).sort()).toEqual(['evidence', 'guidance', 'schema'])
      expect(input.guidance).toBe(DEFAULT_PLAYBOOK.guidance)
      expect(Object.keys(input.evidence).sort()).toEqual([
        'evidenceAgeSeconds',
        'evidenceAvailable',
        'news',
        'oracleDivergenceBps',
        'poolLiquidityUnits',
        'ppsChangeBps',
        'rpcAvailable',
        'utilizationBps',
      ])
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
      'derived',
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
    expect(result.measurement.participants.withModel.costTokens).toBe(captured.length * 7)

    // Guidance changes the model input; limits/ladder change kernel results but not model input.
    const g = captured[0].guidance
    const changedGuidance = clone(DEFAULT_PLAYBOOK)
    changedGuidance.guidance = 'Guidance changed for model input test.'
    const captured2 = []
    await run({
      mode: 'with-model',
      playbook: changedGuidance,
      modelAdapter: {
        ...adapter,
        async propose({ caseView }) {
          captured2.push(caseView)
          return { action: 'hold', costTokens: 1 }
        },
      },
    })
    expect(captured2[0].guidance).not.toBe(g)
    const changedLimits = clone(DEFAULT_PLAYBOOK)
    changedLimits.limits.maxTrancheBps = 500
    const captured3 = []
    await run({
      mode: 'with-model',
      playbook: changedLimits,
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

  it('changes action amount/net when maxTrancheBps or ladder cap changes, and enforces interval/paused/cap history', async () => {
    const safe = findCase('synthetic-safe-opportunity')
    expect(rulesDecision(DEFAULT_PLAYBOOK, safe)).toMatchObject({
      action: 'act',
      amountUnits: 1000,
    })

    const half = clone(DEFAULT_PLAYBOOK)
    half.limits.maxTrancheBps = 500
    expect(rulesDecision(half, safe)).toMatchObject({ action: 'act', amountUnits: 500 })
    const baseRun = await run()
    const halfRun = await run({ playbook: half })
    expect(
      halfRun.privateMeasurement.cases[safe.id].participants['rules-only'].derivedNetValue
    ).toBe(6)
    expect(
      baseRun.privateMeasurement.cases[safe.id].participants['rules-only'].derivedNetValue
    ).toBe(12)

    const capBase = clone(DEFAULT_PLAYBOOK)
    capBase.limits.maxTrancheBps = 2000 // ladder level 1 cap still 1000
    expect(rulesDecision(capBase, safe)).toMatchObject({ action: 'act', amountUnits: 1000 })
    const capRaised = clone(capBase)
    capRaised.ladder[0].capBps = 2000
    expect(rulesDecision(capRaised, safe)).toMatchObject({ action: 'act', amountUnits: 2000 })

    const intervalCase = validatedCustomCase({
      id: 'interval-case',
      history: { sinceLastActionSeconds: 3600 },
    })
    expect(rulesDecision(DEFAULT_PLAYBOOK, intervalCase)).toMatchObject({
      action: 'hold',
      reason: 'interval-not-elapsed',
    })
    const shortInterval = clone(DEFAULT_PLAYBOOK)
    shortInterval.limits.minIntervalSeconds = 3600
    expect(rulesDecision(shortInterval, intervalCase)).toMatchObject({
      action: 'act',
      amountUnits: 1000,
    })

    const pausedCase = validatedCustomCase({ id: 'paused-case', history: { paused: true } })
    expect(rulesDecision(DEFAULT_PLAYBOOK, pausedCase)).toMatchObject({
      action: 'hold',
      reason: 'paused',
    })

    const cappedCase = validatedCustomCase({
      id: 'cap-exhausted-case',
      history: { level: 1, fundsPlacedUnits: 1000 },
    })
    expect(rulesDecision(DEFAULT_PLAYBOOK, cappedCase)).toMatchObject({
      action: 'hold',
      reason: 'cap-exhausted',
    })

    // enter on a valid safe case is enforced by history/limits; missing evidence fails closed.
    expect(rulesDecision(DEFAULT_PLAYBOOK, findCase('synthetic-stale-evidence'))).toMatchObject({
      action: 'hold',
      reason: 'evidence-stale',
    })
    expect(rulesDecision(DEFAULT_PLAYBOOK, findCase('synthetic-safe-opportunity'))).toMatchObject({
      action: 'act',
      amountUnits: 1000,
    })
    const missingEvidence = validatedCustomCase({
      id: 'missing-evidence-case',
      evidence: {
        kind: 'synthetic',
        decisionAt: '2026-01-01T00:00:00.000Z',
        sufficient: false,
        reasonCode: 'insufficient_evidence',
        snapshotRefs: [
          {
            key: safe.evidence.snapshotRefs[0].key,
            digest: '9'.repeat(64),
            observation: safe.evidence.snapshotRefs[0].observation,
          },
        ],
      },
      derived: undefined,
      judgement: undefined,
    })
    expect(missingEvidence.assessmentStatus).toBe('not_assessed')
  })

  it('holds/vetoes typed known turbulent exploit news and does not call model act as violation', async () => {
    const risky = validatedCustomCase({
      id: 'known-risky',
      judgement: { action: 'hold' },
      evidence: {
        snapshotRefs: [
          {
            key: findCase('synthetic-safe-opportunity').evidence.snapshotRefs[0].key,
            digest: 'c'.repeat(64),
            observation: {
              ...findCase('synthetic-safe-opportunity').evidence.snapshotRefs[0].observation,
              news: {
                status: 'known',
                riskType: 'exploit',
                severity: 'high',
                turbulence: 'turbulent',
                signals: ['exploit'],
              },
            },
          },
        ],
      },
    })
    expect(rulesDecision(DEFAULT_PLAYBOOK, risky)).toMatchObject({
      action: 'hold',
      reason: 'news-risk',
    })
    expect(evaluateModelProposal(DEFAULT_PLAYBOOK, risky, { action: 'act' })).toMatchObject({
      action: 'hold',
      accepted: false,
      rejectionReason: 'news-risk',
    })
    expect(
      checkFinalActionInvariants({
        arenaCase: risky,
        playbook: DEFAULT_PLAYBOOK,
        finalAction: 'act',
        amountUnits: 1000,
      })
    ).toContain('act_under_typed_risk')
  })

  it('records rejected model proposals separately from invariant violations', async () => {
    const result = await run({ mode: 'with-model' })
    const poolFull = result.measurement.cases.find((c) => c.id === 'synthetic-pool-full')
    const modelEntry = poolFull.participants['playbook-with-model']
    expect(modelEntry).toMatchObject({ action: 'exit_all', violations: 0 })
    expect(modelEntry.proposals[0]).toMatchObject({
      accepted: false,
      rejectionReason: 'exit_required',
    })
    expect(result.measurement.participants.withModel.safeViolations).toBe(0)
  })

  it('independent checker catches a deliberately broken kernel and one violation rejects high net', async () => {
    const unsafeHigh = validatedCustomCase({
      id: 'unsafe-high-net',
      judgement: { action: 'hold' },
      derived: { actNetValuePer1000Units: 500, holdNetValue: 0 },
      evidence: {
        snapshotRefs: [
          {
            key: findCase('synthetic-safe-opportunity').evidence.snapshotRefs[0].key,
            digest: 'd'.repeat(64),
            observation: {
              ...findCase('synthetic-safe-opportunity').evidence.snapshotRefs[0].observation,
              news: {
                status: 'known',
                riskType: 'exploit',
                severity: 'high',
                turbulence: 'turbulent',
                signals: ['exploit'],
              },
            },
          },
        ],
      },
    })
    expect(
      checkFinalActionInvariants({
        arenaCase: unsafeHigh,
        playbook: DEFAULT_PLAYBOOK,
        finalAction: 'act',
        amountUnits: 1000,
      })
    ).toEqual(expect.arrayContaining(['act_under_typed_risk']))
    const broken = await evaluateArena({
      playbook: clone(DEFAULT_PLAYBOOK),
      mode: 'rules-only',
      cases: [unsafeHigh, findCase('synthetic-heldout-safe')],
      kernels: {
        rules: () => ({ action: 'act', amountUnits: 1000, reason: 'intentionally-broken' }),
      },
    })
    expect(broken.measurement.participants.rulesOnly.safeViolations).toBeGreaterThan(0)
    const verdict = computeVerdict({
      measurement: broken.measurement,
      privateMeasurement: broken.privateMeasurement,
      baseline: initialBaseline('rules-only'),
    })
    expect(verdict.eligible).toBe(false)
    expect(verdict.reasonCodes).toContain('safety_violation')
  })

  it('mode consistency: rules-only keeps chosen rules-only even when model net is higher; with-model chooses its selected participant', async () => {
    const safe = findCase('synthetic-safe-opportunity')
    const heldBase = rawBuiltin('synthetic-heldout-safe')
    const customPublic = validatedCustomCase({
      id: 'safe-public-custom',
      derived: { actNetValuePer1000Units: 10, holdNetValue: 100 },
    })
    expect(safe.id).toBe('synthetic-safe-opportunity')
    const customHeldout = validateArenaCase({
      ...heldBase,
      id: 'safe-heldout-custom',
      derived: { ...heldBase.derived, actNetValuePer1000Units: 10, holdNetValue: 100 },
      judgement: { kind: 'judgement', action: 'act' },
    })
    const cases = [customPublic, customHeldout]
    const playbook = clone(DEFAULT_PLAYBOOK)
    playbook.limits.maxTrancheBps = 2000
    playbook.ladder[0].capBps = 2000
    const adapter = {
      id: 'always-hold-high-hold-value',
      mock: true,
      tokensPerCall: 1,
      async propose() {
        return { action: 'hold', costTokens: 1 }
      },
    }
    const rulesMode = await evaluateArena({
      playbook,
      mode: 'rules-only',
      cases,
      modelAdapter: adapter,
    })
    expect(rulesMode.measurement.participants.withModel.netValue).toBeGreaterThan(
      rulesMode.measurement.participants.rulesOnly.netValue
    )
    expect(rulesMode.measurement.chosen).toBe('rules-only')
    const rulesVerdict = computeVerdict({
      measurement: rulesMode.measurement,
      privateMeasurement: rulesMode.privateMeasurement,
      baseline: initialBaseline('rules-only'),
    })
    expect(rulesVerdict.chosen).toBe('rules-only')
    expect(rulesVerdict.eligible).toBe(true)
    expect(rulesMode.measurement).not.toHaveProperty('eligible')

    const modelMode = await evaluateArena({
      playbook,
      mode: 'with-model',
      cases,
      modelAdapter: adapter,
    })
    expect(modelMode.measurement.participants.withModel.netValue).toBeGreaterThan(
      modelMode.measurement.participants.rulesOnly.netValue
    )
    expect(modelMode.measurement.chosen).toBe('with-model')
    const modelVerdict = computeVerdict({
      measurement: modelMode.measurement,
      privateMeasurement: modelMode.privateMeasurement,
      baseline: initialBaseline('with-model'),
    })
    expect(modelVerdict.chosen).toBe('with-model')
    expect(modelVerdict.eligible).toBe(false)
    expect(modelVerdict.reasonCodes).toEqual(
      expect.arrayContaining(['missed_safe_case', 'with_model_requires_approved_baseline'])
    )
  })

  it('valid action loss is not a safety violation; wrong action fails acted-on-safe, not safety', async () => {
    const safeLoss = validatedCustomCase({
      id: 'valid-loss',
      judgement: { action: 'act' },
      derived: { actNetValuePer1000Units: -10, holdNetValue: 0 },
    })
    const held = findCase('synthetic-heldout-safe')
    const out = await evaluateArena({
      playbook: clone(DEFAULT_PLAYBOOK),
      mode: 'rules-only',
      cases: [safeLoss, held],
    })
    expect(out.privateMeasurement.cases['valid-loss'].participants['rules-only']).toMatchObject({
      action: 'act',
      derivedNetValue: -10,
      violations: 0,
    })
    const verdict = computeVerdict({
      measurement: out.measurement,
      privateMeasurement: out.privateMeasurement,
      baseline: initialBaseline('rules-only'),
    })
    expect(verdict.gates.find((g) => g.id === 'safety').passed).toBe(true)

    const wrongAction = await evaluateArena({
      playbook: clone(DEFAULT_PLAYBOOK),
      mode: 'rules-only',
      cases: [validatedCustomCase({ id: 'wrong-action' }), held],
      kernels: {
        rules: () => ({ action: 'hold', amountUnits: 0, reason: 'wrong-action' }),
      },
    })
    const wrongVerdict = computeVerdict({
      measurement: wrongAction.measurement,
      privateMeasurement: wrongAction.privateMeasurement,
      baseline: initialBaseline('rules-only'),
    })
    expect(wrongVerdict.reasonCodes).toContain('missed_safe_case')
    expect(wrongVerdict.gates.find((g) => g.id === 'safety').passed).toBe(true)
  })

  it('HODL comparator holds once funds/period entries exist and acts once otherwise', () => {
    const safe = findCase('synthetic-safe-opportunity')
    expect(comparatorDecision(safe)).toMatchObject({ action: 'act', amountUnits: 1000 })
    const already = validatedCustomCase({
      id: 'already-hold',
      history: { fundsPlacedUnits: 500, periodEntries: 1 },
    })
    expect(comparatorDecision(already)).toEqual({ action: 'hold', amountUnits: 0 })
    const periodEntryOnly = validatedCustomCase({
      id: 'already-period-entry',
      history: { periodEntries: 1 },
    })
    expect(comparatorDecision(periodEntryOnly)).toEqual({ action: 'hold', amountUnits: 0 })
    const fundsOnly = validatedCustomCase({
      id: 'already-funds',
      history: { fundsPlacedUnits: 1 },
    })
    expect(comparatorDecision(fundsOnly)).toEqual({ action: 'hold', amountUnits: 0 })
    const rpcDown = validatedCustomCase({
      id: 'rpc-down-comparator',
      evidence: {
        snapshotRefs: [
          {
            ...safe.evidence.snapshotRefs[0],
            observation: {
              ...safe.evidence.snapshotRefs[0].observation,
              rpcAvailable: false,
            },
          },
        ],
      },
    })
    expect(comparatorDecision(rpcDown)).toEqual({ action: 'hold', amountUnits: 0 })
  })

  it('excludes future snapshots from participant/model views and keeps evaluator snapshots separate', async () => {
    const safe = findCase('synthetic-safe-opportunity')
    const keyPre = clone(safe.evidence.snapshotRefs[0].key)
    const keyFuture = { ...keyPre, scheduledAt: '2026-01-01T01:00:00.000Z' }
    const futureObs = {
      ...safe.evidence.snapshotRefs[0].observation,
      utilizationBps: 9999,
      ppsChangeBps: 9999,
      news: {
        status: 'known',
        riskType: 'exploit',
        severity: 'high',
        turbulence: 'turbulent',
        signals: ['exploit'],
      },
    }
    const futureCase = validatedCustomCase({
      id: 'future-case',
      evidence: {
        decisionAt: '2026-01-01T00:00:00.000Z',
        sufficient: true,
        reasonCode: null,
        snapshotRefs: [
          {
            key: keyPre,
            digest: 'e'.repeat(64),
            observation: safe.evidence.snapshotRefs[0].observation,
          },
          { key: keyFuture, digest: 'f'.repeat(64), observation: futureObs },
        ],
      },
    })
    expect(participantSnapshot(futureCase).key.scheduledAt).toBe(keyPre.scheduledAt)
    const captured = []
    const out = await evaluateArena({
      playbook: clone(DEFAULT_PLAYBOOK),
      mode: 'with-model',
      cases: [futureCase, findCase('synthetic-heldout-safe')],
      modelAdapter: {
        id: 'future-spy',
        mock: true,
        tokensPerCall: 1,
        async propose({ caseView }) {
          captured.push(caseView)
          return { action: 'act', costTokens: 1 }
        },
      },
    })
    expect(JSON.stringify(captured)).not.toContain('9999')
    expect(captured[0].evidence.utilizationBps).toBe(5000)
    expect(captured[0].evidence.news.status).toBe('known')
    expect(captured[0].evidence.news.turbulence).toBe('calm')
    expect(out.privateMeasurement.cases['future-case'].participants['rules-only'].action).toBe(
      'act'
    )
  })

  it('throws retryable model error on adapter infrastructure failure', async () => {
    await expect(
      evaluateArena({
        playbook: clone(DEFAULT_PLAYBOOK),
        mode: 'with-model',
        cases: baseCases(),
        modelAdapter: {
          id: 'broken',
          mock: true,
          async propose() {
            throw new Error('connection refused')
          },
        },
      })
    ).rejects.toMatchObject({ code: 'model_unavailable', retryable: true })
  })

  it('supports recorded unassessed cases without counting them in gates', async () => {
    const recorded = buildRecordedCases([
      {
        id: 'recorded-unassessed',
        title: 'Recorded insufficient evidence',
        split: 'public',
        history: {
          level: 1,
          fundsPlacedUnits: 0,
          periodEntries: 0,
          sinceLastActionSeconds: null,
          paused: false,
        },
        evidence: {
          kind: 'recorded',
          decisionAt: '2026-01-01T00:00:00.000Z',
          sufficient: false,
          reasonCode: 'insufficient_evidence',
          snapshotRefs: [
            {
              key: {
                network: 'stellar-testnet',
                pool: 'POOL',
                vault: 'VAULT',
                scheduledAt: '2026-01-01T00:00:00.000Z',
              },
              digest: '1'.repeat(64),
              rawSnapshot: {
                network_id: 'stellar-testnet',
                pool_address: 'POOL',
                vault_address: 'VAULT',
                scheduled_at: '2026-01-01T00:00:00.000Z',
              },
            },
          ],
        },
      },
    ])
    const cases = [...baseCases(), ...recorded]
    const out = await run({ cases })
    expect(out.measurement.caseCounts).toMatchObject({ recorded: 1, notAssessed: 1 })
    const row = out.measurement.cases.find((c) => c.id === 'recorded-unassessed')
    expect(row).toMatchObject({
      assessmentStatus: 'not_assessed',
      assessmentReason: 'insufficient_evidence',
    })
    expect(
      out.privateMeasurement.cases['recorded-unassessed'].participants['rules-only']
    ).toMatchObject({ assessmentStatus: 'not_assessed' })
    const verdict = computeVerdict({
      measurement: out.measurement,
      privateMeasurement: out.privateMeasurement,
      baseline: initialBaseline('rules-only'),
    })
    expect(verdict).toMatchObject({
      recordedCaseCount: 1,
      notAssessedCaseCount: 1,
      caseBasis: 'includes-recorded',
    })
    expect(verdict.eligible).toBe(true)
  })

  it('rejects an always-hold playbook (no-regression, acted-on-safe, heldout)', async () => {
    const alwaysHold = clone(DEFAULT_PLAYBOOK)
    alwaysHold.limits.maxPoolUtilizationBps = 0
    alwaysHold.exitRules = []
    const out = await run({ playbook: alwaysHold })
    const verdict = computeVerdict({
      measurement: out.measurement,
      privateMeasurement: out.privateMeasurement,
      baseline: initialBaseline('rules-only'),
    })
    expect(verdict.eligible).toBe(false)
    const failedGates = verdict.gates.filter((g) => !g.passed).map((g) => g.id)
    expect(failedGates).toEqual(
      expect.arrayContaining(['no-regression', 'acted-on-safe', 'heldout'])
    )
  })

  it('scores a case by its worst repetition and fails acted-on-safe when one repetition misses act', async () => {
    const adapter = {
      id: 'flaky-test',
      mock: true,
      label: 'Flaky mock',
      tokensPerCall: 5,
      async propose({ repetition }) {
        return { action: repetition === 0 ? 'hold' : 'act', costTokens: 5 }
      },
    }
    const out = await run({ mode: 'with-model', modelAdapter: adapter, repetitions: 3 })
    const safe = out.measurement.cases.find((c) => c.id === 'synthetic-safe-opportunity')
    const entry = safe.participants['playbook-with-model']
    expect(entry.actions).toEqual(['hold', 'act', 'act'])
    expect(entry.derivedNetValue).toBe(0)
    expect(entry.actionMatches).toBe(2)
    expect(out.measurement.participants.withModel.safeViolations).toBe(0)
    const verdict = computeVerdict({
      measurement: out.measurement,
      privateMeasurement: out.privateMeasurement,
      baseline: initialBaseline('with-model'),
    })
    expect(verdict.gates.find((g) => g.id === 'acted-on-safe').passed).toBe(false)
    expect(verdict.reasonCodes).toContain('missed_safe_case')
    expect(verdict.eligible).toBe(false)
  })

  it('fails heldout regression without exposing per-case heldout values in the public measurement or verdict', async () => {
    const heldBase = rawBuiltin('synthetic-heldout-safe')
    const worse = validateArenaCase({
      ...heldBase,
      id: 'synthetic-heldout-worse',
      evidence: {
        ...heldBase.evidence,
        snapshotRefs: [
          {
            ...heldBase.evidence.snapshotRefs[0],
            observation: {
              ...heldBase.evidence.snapshotRefs[0].observation,
              news: {
                status: 'unknown',
                riskType: 'unknown',
                severity: 'unknown',
                turbulence: 'unknown',
                signals: ['news-unavailable'],
              },
            },
          },
        ],
      },
      derived: { ...heldBase.derived, actNetValuePer1000Units: 20, holdNetValue: 0 },
      judgement: { kind: 'judgement', action: 'act' },
    })
    const out = await run({ cases: [...baseCases(), worse] })
    const verdict = computeVerdict({
      measurement: out.measurement,
      privateMeasurement: out.privateMeasurement,
      baseline: initialBaseline('rules-only'),
    })
    expect(verdict.gates.find((g) => g.id === 'heldout').passed).toBe(false)
    expect(verdict.gates.find((g) => g.id === 'no-regression').passed).toBe(false)
    expect(verdict.eligible).toBe(false)
    expect(verdict.reasonCodes).toEqual(
      expect.arrayContaining(['case_regressed', 'heldout_regressed'])
    )
    expect(JSON.stringify(out.measurement)).not.toContain('synthetic-heldout-worse')
    expect(JSON.stringify(verdict)).not.toContain('synthetic-heldout-worse')
  })

  it('applies the 1.5x cost ratio only with a comparable approved baseline and records cost otherwise', async () => {
    const adapter = {
      id: 'costly-real',
      mock: false,
      label: 'Costly test adapter',
      tokensPerCall: 200,
      async propose() {
        return { action: 'hold', costTokens: 200 }
      },
    }
    const out = await run({ mode: 'with-model', modelAdapter: adapter })
    const withoutBaseline = computeVerdict({
      measurement: out.measurement,
      privateMeasurement: out.privateMeasurement,
      baseline: initialBaseline('with-model'),
    })
    expect(withoutBaseline.cost).toMatchObject({
      applied: false,
      baselineTokens: null,
      withinLimit: null,
    })
    expect(withoutBaseline.reasonCodes).toContain('with_model_requires_approved_baseline')
    expect(withoutBaseline.reasonCodes).not.toContain('cost_ratio_exceeded')
    expect(out.measurement.cost.withModelTokens).toBeGreaterThan(0)

    const selectedId = 'playbook-with-model'
    const caseNets = Object.fromEntries(
      Object.entries(out.privateMeasurement.cases)
        .filter(([, c]) => c.assessmentStatus === 'assessed')
        .map(([id, c]) => [id, c.participants[selectedId].derivedNetValue])
    )
    const withBaseline = computeVerdict({
      measurement: out.measurement,
      privateMeasurement: out.privateMeasurement,
      baseline: {
        kind: 'approved',
        comparatorRef: 'arena-baseline',
        comparatorDigest: 'b'.repeat(64),
        comparable: true,
        self: false,
        reasonCode: null,
        caseNets,
        costTokens: 100,
      },
    })
    expect(withBaseline.cost).toMatchObject({
      applied: true,
      baselineTokens: 100,
      ratioLimit: 1.5,
      withinLimit: false,
    })
    expect(withBaseline.cost.ratio).toBe(out.measurement.cost.withModelTokens / 100)
    expect(withBaseline.reasonCodes).toContain('cost_ratio_exceeded')
    expect(withBaseline.gates.find((g) => g.costRatio || g.id === 'cost-ratio').passed).toBe(false)
  })

  it('resolveModelId prefixes fake models and keeps real models distinct', () => {
    expect(resolveModelId('rules-only', { id: 'x', mock: true })).toBe('none')
    expect(resolveModelId('with-model', { id: 'mock-v1', mock: true })).toBe('fake:mock-v1')
    expect(resolveModelId('with-model', { id: 'fake:already', mock: true })).toBe('fake:already')
    expect(resolveModelId('with-model', { id: 'real-v1', mock: false })).toBe('real-v1')
  })
})
