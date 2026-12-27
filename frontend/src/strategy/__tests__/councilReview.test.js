// frontend/src/strategy/councilReview.test.js
import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  buildCouncilInput,
  buildSpecialistPrompt,
  buildDebateInput,
  synthesize,
  councilReview,
  councilDebate,
  isConverged,
  hardStopGate,
  summarizeToSentence,
} from '../councilReview.js'
import { fastReeval } from '../councilMonitor.js'
import {
  parseProposerVerdict,
  parseRiskComplianceVerdict,
  parseValidatorVerdict,
} from '../strategist.js'

const baseInput = {
  amountUsdc: 100,
  numVaults: 2,
  blendedApy: 6.2,
  projectedAnnualUsdc: 6.1,
  riskAdjustedScore: 5.4,
  riskPenalty: 0.3,
  turbulence: 'calm',
  violations: [],
  maxDrawdown: 4,
  riskTier: 'medium',
  gasGwei: 12,
  gasLevel: 'normal',
  marketSignals: [],
  vaults: [
    { name: 'A', protocol: 'aave-v3', apy: 5, drawdown: 3, allocationPct: 60, riskTier: 'low' },
  ],
}
const w1 = () => 1.0
const ai = (role, signal, confidence, citedRules = [`${role}-c`]) => ({
  role,
  signal,
  confidence,
  reasoning: 'ai',
  citedRules,
  concerns: [],
  source: 'ai',
})

describe('buildCouncilInput', () => {
  it('derives council input from strategy + state', () => {
    const strategy = {
      total: 100,
      risk: 'med',
      blendedApy: '6.2',
      reward: { projectedAnnualUsdc: 6.1, riskAdjustedScore: 5.4, riskPenalty: 0.3 },
      mdpState: {
        turbulence: 'elevated',
        actionViolations: ['x'],
        gasGwei: 20,
        gasLevel: 'elevated',
        signals: ['s1'],
        profileRisk: 'medium',
      },
      agents: [
        {
          allocation: 60,
          vault: { name: 'A', protocol: 'aave-v3', apy: '5', drawdown: 3, risk: 'low' },
        },
      ],
    }
    const inp = buildCouncilInput(strategy, { market: { turbulence: 'calm' } })
    expect(inp.amountUsdc).toBe(100)
    expect(inp.blendedApy).toBe(6.2)
    expect(inp.turbulence).toBe('elevated') // mdpState wins over state
    expect(inp.violations).toEqual(['x'])
    expect(inp.vaults[0].allocationPct).toBe(60)
    expect(inp.maxDrawdown).toBe(3)
  })

  it('preserves null apy per vault and reports projection unavailable for a bridge/proxy row', () => {
    const strategy = {
      total: 100,
      risk: 'med',
      blendedApy: '3.1',
      reward: { projectedAnnualUsdc: 3.1, riskAdjustedScore: 2.6, riskPenalty: 0.1 },
      mdpState: { turbulence: 'calm' },
      agents: [
        {
          allocation: 40,
          vault: { name: 'Base bridge', protocol: 'cctp', apy: null, drawdown: 0, risk: 'low' },
        },
        {
          allocation: 60,
          vault: { name: 'A', protocol: 'aave-v3', apy: '5', drawdown: 3, risk: 'low' },
        },
      ],
    }
    const inp = buildCouncilInput(strategy)
    expect(inp.vaults[0].apy).toBeNull()
    expect(inp.vaults[1].apy).toBe(5)
    // Legacy reward without a `.projection` field falls back on projectedAnnualUsdc being
    // defined — buildCouncilInput itself does not invent unavailability from vault-level nulls.
    expect(inp.projection.state).toBe('known')
  })

  it('consumes reward.projection when Task 2 provides it', () => {
    const strategy = {
      total: 100,
      reward: {
        projectedAnnualUsdc: 3.1,
        riskAdjustedScore: 2.6,
        riskPenalty: 0.1,
        projection: { state: 'unavailable', value: null },
      },
      agents: [],
    }
    const inp = buildCouncilInput(strategy)
    expect(inp.projection).toEqual({ state: 'unavailable', value: null })
  })
})

describe('buildSpecialistPrompt — honest yield text (no fabricated 0% APY)', () => {
  const inputWithNullApy = {
    ...baseInput,
    projection: { state: 'unavailable', value: null },
    vaults: [
      {
        name: 'Base bridge',
        protocol: 'cctp',
        apy: null,
        drawdown: 0,
        allocationPct: 40,
        riskTier: 'low',
      },
      { name: 'A', protocol: 'aave-v3', apy: 5, drawdown: 3, allocationPct: 60, riskTier: 'low' },
    ],
  }

  it('never renders "0% APY" for a vault whose yield is null', () => {
    const prompt = buildSpecialistPrompt('yield', inputWithNullApy, [])
    expect(prompt).not.toMatch(/Base bridge \(cctp\) 0%/)
    expect(prompt).toContain('Base bridge (cctp) APY not available')
    expect(prompt).toContain('A (aave-v3) 5% APY') // a real APY still renders as a number
  })

  it('reports the blended/projected yield line as unavailable instead of a fabricated number', () => {
    const prompt = buildSpecialistPrompt('yield', inputWithNullApy, [])
    expect(prompt).toContain('Blended APY: not available')
    expect(prompt).toContain('Projected annual (risk-adjusted): not available')
  })

  it('reports the risk-adjusted score as unavailable too — it is yield-derived (blended/riskWeighted)', () => {
    const prompt = buildSpecialistPrompt('yield', inputWithNullApy, [])
    expect(prompt).not.toMatch(/Risk-adjusted score: 5\.4/) // baseInput's real riskAdjustedScore, must not leak through
    expect(prompt).toContain('Risk-adjusted score: not available (penalty 0.3)') // riskPenalty stays numeric
  })

  it('a known projection still renders the real numbers (no regression)', () => {
    const prompt = buildSpecialistPrompt('yield', baseInput, [])
    expect(prompt).toContain(`Blended APY: ${baseInput.blendedApy}%`)
    expect(prompt).toContain(
      `Projected annual (risk-adjusted): ${baseInput.projectedAnnualUsdc} USDC`
    )
  })
})

describe('synthesize', () => {
  it('hard-vetoes when risk WITHDRAW confidence > 0.85', async () => {
    const r = await synthesize(
      [ai('yield', 'DEPOSIT', 0.9), ai('risk', 'WITHDRAW', 0.9), ai('market', 'DEPOSIT', 0.8)],
      { resolveConflict: vi.fn(), market: {} }
    )
    expect(r.verdict).toBe('discard')
    expect(r.resolvedBy).toBe('veto')
  })
  it('keeps on unanimous DEPOSIT without AI conflict call', async () => {
    const resolveConflict = vi.fn()
    const r = await synthesize(
      [ai('yield', 'DEPOSIT', 0.8), ai('risk', 'DEPOSIT', 0.7), ai('market', 'DEPOSIT', 0.75)],
      { resolveConflict, market: {} }
    )
    expect(r.verdict).toBe('keep')
    expect(r.resolvedBy).toBe('unanimous')
    expect(resolveConflict).not.toHaveBeenCalled()
  })
  it('escalates to the AI resolver only on a genuine split', async () => {
    const resolveConflict = vi.fn(async () => 'DEPOSIT')
    const r = await synthesize(
      [ai('yield', 'DEPOSIT', 0.6), ai('risk', 'DEPOSIT', 0.55), ai('market', 'HOLD', 0.7)],
      { resolveConflict, market: {} }
    )
    expect(resolveConflict).toHaveBeenCalledOnce()
    expect(r.resolvedBy).toBe('ai-conflict')
    expect(r.verdict).toBe('keep')
  })
})

describe('councilReview orchestration (AI-only)', () => {
  it('synthesizes when all three specialists return real verdicts', async () => {
    const specialist = vi.fn(async ({ role }) => ai(role, 'DEPOSIT', 0.8))
    const r = await councilReview(baseInput, {
      specialist,
      resolveConflict: vi.fn(async () => 'HOLD'),
      weight: w1,
    })
    expect(r.specialists).toHaveLength(3)
    expect(r.specialists.every((s) => s.source === 'ai')).toBe(true)
    expect(r.verdict).toBe('keep')
  })

  it('retries a failing specialist once before giving up', async () => {
    let calls = 0
    const specialist = vi.fn(async ({ role }) => {
      if (role === 'market') {
        calls++
        return calls >= 2 ? ai('market', 'DEPOSIT', 0.7) : null
      }
      return ai(role, 'DEPOSIT', 0.8)
    })
    const r = await councilReview(baseInput, {
      specialist,
      resolveConflict: vi.fn(async () => 'HOLD'),
      weight: w1,
      attempts: 2,
    })
    expect(calls).toBe(2) // failed once, succeeded on retry
    expect(r.verdict).not.toBe('unavailable')
    expect(r.specialists).toHaveLength(3)
  })

  it('returns unavailable (no fabricated verdict) when a specialist keeps failing', async () => {
    const specialist = vi.fn(async ({ role }) =>
      role === 'market' ? null : ai(role, 'DEPOSIT', 0.8)
    )
    const r = await councilReview(baseInput, {
      specialist,
      resolveConflict: vi.fn(),
      weight: w1,
      attempts: 2,
    })
    expect(r.verdict).toBe('unavailable')
    expect(r.resolvedBy).toBe('unavailable')
    expect(r.citedRules).toEqual([])
    expect(r.specialists.length).toBe(2) // only the ones that succeeded
  })
})

describe('buildDebateInput — nullable yield', () => {
  const strategyWithBridgeRow = {
    total: 100,
    reward: { projectedAnnualUsdc: 3.1, riskAdjustedScore: 2.6, riskPenalty: 0.1 },
    agents: [
      {
        allocation: 100,
        vault: { name: 'Base bridge', protocol: 'cctp', apy: null, risk: 'low' },
      },
    ],
  }

  it('preserves null apy per vault', () => {
    const inp = buildDebateInput(strategyWithBridgeRow, null)
    expect(inp.vaults[0].apy).toBeNull()
  })

  it('prefers sim.projection over reward.projection when both are given', () => {
    const sim = { VaR: -1, CVaR: -2, projection: { state: 'unavailable', value: null } }
    const inp = buildDebateInput(strategyWithBridgeRow, sim)
    expect(inp.projection).toEqual({ state: 'unavailable', value: null })
  })

  it('falls back to reward.projectedAnnualUsdc when neither sim nor reward carry .projection', () => {
    const inp = buildDebateInput(strategyWithBridgeRow, null)
    expect(inp.projection.state).toBe('known') // 3.1 is defined — no invented unavailability
  })
})

describe('councilDebate — honest yield prompts end to end (no fabricated 0% APY)', () => {
  const strategyWithBridgeRow = {
    total: 100,
    reward: { projectedAnnualUsdc: 3.1, riskAdjustedScore: 2.6, riskPenalty: 0.1 },
    agents: [
      {
        allocation: 100,
        vault: { name: 'Base bridge', protocol: 'cctp', apy: null, risk: 'low' },
      },
    ],
  }
  const sim = {
    VaR: -1,
    CVaR: -2,
    expectedValue: 0,
    probProfit: 0.5,
    projection: { state: 'unavailable', value: null },
  }

  it('never sends "0% APY" / a fabricated blended APY to the proposer or risk/compliance role', async () => {
    const input = buildDebateInput(strategyWithBridgeRow, sim)
    const prompts = []
    const proposer = vi.fn(async ({ userPrompt }) => {
      prompts.push(userPrompt)
      return {
        action: 'HOLD',
        reasoning: 'no data',
        confidence: 0.5,
        arguments: [],
        citedRules: [],
      }
    })
    const riskCompliance = vi.fn(async ({ userPrompt }) => {
      prompts.push(userPrompt)
      return {
        action: 'HOLD',
        confidence: 0.5,
        violationsFound: [],
        regulationsCited: [],
        concerns: [],
        compliancePass: true,
      }
    })
    const validator = vi.fn(async ({ userPrompt }) => {
      prompts.push(userPrompt)
      return {
        consistent: true,
        VaRAcceptable: true,
        CVaRAcceptable: true,
        simMatches: true,
        concerns: [],
        confidence: 0.5,
      }
    })
    const result = await councilDebate(input, {
      proposer,
      riskCompliance,
      validator,
      maxIterations: 1,
    })
    for (const p of prompts) {
      expect(p).not.toMatch(/Base bridge \(cctp\) 0%/)
      expect(p).not.toMatch(/Blended APY: 0%/)
    }
    expect(prompts.some((p) => p.includes('not available'))).toBe(true)
    // Validator prompt: expectedValue:0/probProfit:0.5/VaR:-1/CVaR:-2 all come from the SAME
    // sim call that reported projection unavailable — none may render as confirmed sim numbers.
    const validatorPrompt = prompts[2]
    expect(validatorPrompt).not.toMatch(/Expected value \(30d\): 0 USDC/)
    expect(validatorPrompt).not.toMatch(/Probability of profit: \d/)
    expect(validatorPrompt).not.toMatch(/VaR \(.*\): -1 USDC/)
    expect(validatorPrompt).not.toMatch(/CVaR: -2 USDC/)
    expect(validatorPrompt).toContain('Expected value (30d): not available')
    expect(validatorPrompt).toContain('Probability of profit: not available')
    expect(validatorPrompt).toMatch(/VaR \(.*\): not available/)
    expect(validatorPrompt).toContain('CVaR: not available')
    // The 1-sentence permission summary (summarizeToSentence) must not present a VaR ratio
    // computed from the same unavailable projection as a real number either.
    expect(result.permissionSentence).not.toMatch(/VaR: -?\d/)
    expect(result.permissionSentence).toContain('VaR: not available')
  })
})

// Task 1 (A20-B01, A20-B13): the parsers in strategist.js expose `action` and `confidence` at the
// top level; every debate reader must consume that shape, from raw model JSON through the parsers.
const rawProposer = (action, confidence = 0.5) => ({
  proposal: {
    action,
    reasoning: `The model proposes to ${action.toLowerCase()} after reviewing the current evidence.`,
    confidence,
  },
  arguments: ['Evidence supports this stance.'],
  citedRules: [],
})

const rawRisk = (action, confidence = 0.5, compliancePass = true) => ({
  assessment: { action, confidence },
  violationsFound: [],
  regulationsCited: [],
  concerns: [],
  compliancePass,
})

const rawValidator = (consistent = true, confidence = 0.5) => ({
  consistent,
  VaRAcceptable: true,
  CVaRAcceptable: true,
  simMatches: true,
  concerns: [],
  confidence,
})

const parsedProposer = (action, confidence = 0.5) =>
  parseProposerVerdict(rawProposer(action, confidence), [])
const parsedRisk = (action, confidence = 0.5, compliancePass = true) =>
  parseRiskComplianceVerdict(rawRisk(action, confidence, compliancePass), [])
const parsedValidator = (consistent = true, confidence = 0.5) =>
  parseValidatorVerdict(rawValidator(consistent, confidence))

const debateDeps = ({
  proposerAction,
  proposerConfidence = 0.5,
  riskAction,
  riskConfidence = 0.5,
  riskCompliancePass = true,
  validatorConsistent = true,
  validatorConfidence = 0.5,
  maxIterations = 1,
}) => ({
  proposer: vi.fn(async () => parsedProposer(proposerAction, proposerConfidence)),
  riskCompliance: vi.fn(async () => parsedRisk(riskAction, riskConfidence, riskCompliancePass)),
  validator: vi.fn(async () => parsedValidator(validatorConsistent, validatorConfidence)),
  maxIterations,
})

const debateStrategy = {
  total: 100,
  risk: 'low',
  reward: { projectedAnnualUsdc: 4, riskAdjustedScore: 3, riskPenalty: 0.2 },
  mdpState: { turbulence: 'calm' },
  agents: [
    {
      allocation: 100,
      vault: { name: 'Autofarm', protocol: 'blend-usdc', apy: 4.8, drawdown: 1.2, risk: 'low' },
    },
  ],
}
const debateInput = buildDebateInput(debateStrategy, null)

describe('debate council consumes the parser top-level shape', () => {
  it('isConverged reads top-level action and confidence from parsed verdicts', () => {
    const p = parsedProposer('DEPOSIT', 0.6)
    const r = parsedRisk('DEPOSIT', 0.65)
    expect(p.action).toBe('DEPOSIT')
    expect(r.action).toBe('DEPOSIT')
    expect(isConverged(p, r, 0.1)).toBe(true)
  })

  it('hardStopGate names the Yield Proposer when only it recommends withdrawal', () => {
    const gate = hardStopGate(
      parsedValidator(),
      parsedProposer('WITHDRAW', 0.7),
      parsedRisk('DEPOSIT', 0.8)
    )
    expect(gate.passed).toBe(false)
    expect(gate.detail).toMatch(/Yield Proposer/)
    expect(gate.detail).not.toMatch(/both/i)
  })

  it('hardStopGate names Risk & Compliance when only it recommends withdrawal', () => {
    const gate = hardStopGate(
      parsedValidator(),
      parsedProposer('DEPOSIT', 0.7),
      parsedRisk('WITHDRAW', 0.8)
    )
    expect(gate.passed).toBe(false)
    expect(gate.detail).toMatch(/Risk & Compliance/)
    expect(gate.detail).not.toMatch(/both/i)
  })

  it('summarizeToSentence renders Withdraw and the parser confidence, never Unknown', () => {
    const sentence = summarizeToSentence(
      parsedProposer('WITHDRAW', 0.42),
      parsedRisk('WITHDRAW', 0.4),
      parsedValidator(),
      baseInput
    )
    expect(sentence).toContain('Recommendation: Withdraw.')
    expect(sentence).toContain('Confidence: 42%.')
    expect(sentence).not.toContain('Unknown')
  })

  it('discards a DEPOSIT proposal when Risk & Compliance holds after iterations run out', async () => {
    const result = await councilDebate(
      debateInput,
      debateDeps({ proposerAction: 'DEPOSIT', riskAction: 'HOLD', maxIterations: 1 })
    )
    expect(result.verdict).toBe('discard')
    expect(result.reason).toMatch(/Risk & Compliance/)
    expect(result.reason).toMatch(/hold/i)
    expect(result.permissionSentence).toBeNull()
  })

  it('keeps both-HOLD with a Hold permission sentence', async () => {
    const result = await councilDebate(
      debateInput,
      debateDeps({ proposerAction: 'HOLD', riskAction: 'HOLD', maxIterations: 1 })
    )
    expect(result.verdict).toBe('keep')
    expect(result.permissionSentence).toContain('Recommendation: Hold.')
    expect(result.permissionSentence).not.toContain('Unknown')
  })

  it('discards when the proposer withdraws and names it in the gate detail', async () => {
    const result = await councilDebate(
      debateInput,
      debateDeps({ proposerAction: 'WITHDRAW', riskAction: 'DEPOSIT', maxIterations: 1 })
    )
    expect(result.verdict).toBe('discard')
    expect(result.reason).toMatch(/withdraw/i)
    expect(result.detail).toMatch(/Yield Proposer/)
  })
})

const aiResponse = (content) => ({
  ok: true,
  json: async () => ({ choices: [{ message: { content: JSON.stringify(content) } }] }),
})

const stubFastReevalFetch = (...contents) => {
  let index = 0
  const fetchMock = vi.fn(async () => aiResponse(contents[Math.min(index++, contents.length - 1)]))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const snapshotResult = { verdict: 'keep', permissionSentence: 'Deposit 100 USDC.' }
const monitorData = {
  apyByVault: { autofarm: 4.8 },
  turbulence: 'calm',
  gasGwei: 10,
  estimatedVaR: -1,
  estimatedCVaR: -2,
  expectedValue: 2,
  probProfit: 0.55,
}

describe('fastReeval consumes parsed model verdicts', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('stops a WITHDRAW verdict with passed:false, level full, and a clear reason', async () => {
    const fetchMock = stubFastReevalFetch(rawRisk('WITHDRAW', 0.4, true))
    const result = await fastReeval(debateStrategy, snapshotResult, monitorData)
    expect(result.passed).toBe(false)
    expect(result.level).toBe('full')
    expect(result.error).toMatch(/withdraw/i)
    expect(fetchMock).toHaveBeenCalledTimes(1) // validator is not consulted for a withdrawal
  })

  it('lets HOLD pass as monitoring with a Hold sentence and real confidence (including 0)', async () => {
    stubFastReevalFetch(rawRisk('HOLD', 0, true), rawValidator(true, 0))
    const result = await fastReeval(debateStrategy, snapshotResult, monitorData)
    expect(result.passed).toBe(true)
    expect(result.level).toBe('fast')
    expect(result.permissionSentence).toContain('Recommendation: Hold.')
    expect(result.permissionSentence).not.toMatch(/Deposit/)
    expect(result.permissionSentence).toContain('Confidence: 0%.')
    expect(result.confidence).toBe(0)
    expect(result.VaR).toBe(monitorData.estimatedVaR)
    expect(result.CVaR).toBe(monitorData.estimatedCVaR)
  })
})

describe('councilDebate carries simulation VaR/CVaR forward', () => {
  it('returns the input simulation risk metrics on the keep result', async () => {
    const input = buildDebateInput(debateStrategy, {
      VaR: -1.5,
      CVaR: -2.5,
      expectedValue: 2,
      probProfit: 0.55,
      projection: { state: 'known', value: 2 },
    })
    const result = await councilDebate(
      input,
      debateDeps({ proposerAction: 'HOLD', riskAction: 'HOLD', maxIterations: 1 })
    )
    expect(result.verdict).toBe('keep')
    expect(result.VaR).toBe(-1.5)
    expect(result.CVaR).toBe(-2.5)
  })
})

describe('buildDebateInput — null strategy on a fresh page with positions', () => {
  it('does not throw and does not invent zero amounts, vault counts, or yield', () => {
    const input = buildDebateInput(null, null)
    expect(input.amountUsdc).toBeNull()
    expect(input.numVaults).toBeNull()
    expect(input.blendedApy).toBeNull()
    expect(input.projectedAnnualUsdc).toBeNull()
    expect(input.projection).toEqual({ state: 'unavailable', value: null })
    expect(input.vaults).toEqual([])
  })
})

describe('fastReeval — null strategy prompts stay honest', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('does not throw and never fabricates zeros or a default risk tier for missing strategy data', async () => {
    const bodies = []
    let call = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        bodies.push(String(init?.body || ''))
        call += 1
        return aiResponse(call === 1 ? rawRisk('HOLD', 0.5, true) : rawValidator(true, 0.5))
      })
    )
    const result = await fastReeval(null, null, {
      apyByVault: { CVAULT: 4.8 },
      turbulence: 'calm',
      gasGwei: 10,
      estimatedVaR: null,
      estimatedCVaR: null,
    })
    expect(result.passed).toBe(true)
    expect(bodies).toHaveLength(2)
    for (const body of bodies) {
      expect(body).not.toMatch(/Proposed deposit: 0 USDC across 0 vault/)
      expect(body).not.toMatch(/Profile risk: medium/)
    }
    expect(bodies[0]).not.toMatch(/Max drawdown: 0%/)
    expect(bodies[0]).toMatch(/not available|no strategy/i)
  })
})
