import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const fakes = vi.hoisted(() => ({
  buildMergedCatalog: vi.fn(),
  loadSettings: vi.fn(),
  runStrategyFetchDag: vi.fn(),
  saveReasoning: vi.fn(),
  saveStrategy: vi.fn(),
  loadVaultSkill: vi.fn(),
}))

vi.mock('../../history/history.js', () => ({
  saveReasoning: (...args) => fakes.saveReasoning(...args),
  saveStrategy: (...args) => fakes.saveStrategy(...args),
}))
vi.mock('../../store/settingsStore.js', () => ({
  loadSettings: () => fakes.loadSettings(),
}))
vi.mock('../fetchDag.js', () => ({
  runStrategyFetchDag: (...args) => fakes.runStrategyFetchDag(...args),
}))
vi.mock('../mergedCatalog.js', () => ({
  buildMergedCatalog: (...args) => fakes.buildMergedCatalog(...args),
}))
vi.mock('../../skills/skillLoader.js', () => ({
  loadVaultSkill: (...args) => fakes.loadVaultSkill(...args),
}))

import { generateStrategy } from '../strategist.js'

const ADDRESS = 'CDWHNHIHOGBPXAK23NCU37BCXRRHCNNCEG6IPE4Q7FXBYLTJ7UYYKM77'
const VAULT = {
  address: ADDRESS,
  protocol: 'blend-usdc',
  name: 'Autofarm to Blend',
  risk: 'low',
  yield_source: 'lending',
  apy: 4.8,
  venueKind: 'stellar-live',
  chain: 'stellar',
  yield: { state: 'live', apy: 4.8, asOf: Date.now() },
}
const AI_RESPONSE = {
  strategy_summary: 'Reliable allocation',
  rationale: 'Use the matched venue',
  selected_vaults: [
    {
      address: ADDRESS,
      protocol: 'blend-usdc',
      name: 'Autofarm to Blend',
      reasoning: 'The matched venue reports a current measured yield.',
      expected_apy: 4.8,
      allocation: 1,
      risk_tier: 'low',
    },
  ],
}

function prepareFallback() {
  fakes.loadSettings.mockReturnValue({
    vaultDataSource: 'live',
    marketContext: false,
    modelPreference: 'auto',
    veniceApiKey: '',
    deepseekApiKey: '',
  })
  fakes.runStrategyFetchDag.mockRejectedValue(new Error('strategy DAG exceeded 15000ms'))
  fakes.buildMergedCatalog.mockReturnValue([VAULT])
  const fetchMock = vi.fn(async () => ({
    ok: true,
    json: async () => ({
      choices: [{ message: { content: JSON.stringify(AI_RESPONSE) } }],
    }),
  }))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('generateStrategy DAG timeout fallback', () => {
  it('uses a static fallback skill with the catalog placeholder instead of reloading the skill', async () => {
    const fetchMock = prepareFallback()
    fakes.loadVaultSkill.mockResolvedValue({ content: 'Skill without placeholder', source: 'mock' })

    const result = await generateStrategy({ amount: 100, riskLevel: 'low', numVaults: 1 })

    expect(result.selected_vaults).toHaveLength(1)
    expect(fakes.loadVaultSkill).not.toHaveBeenCalled()
    const systemPrompt = JSON.parse(fetchMock.mock.calls[0][1].body).messages[0].content
    expect(systemPrompt).toContain(ADDRESS)
    expect(systemPrompt).not.toContain('[VAULT_CATALOG_JSON]')
  })

  it('settles even when loadVaultSkill never resolves', async () => {
    prepareFallback()
    fakes.loadVaultSkill.mockReturnValue(new Promise(() => {}))

    const result = await Promise.race([
      generateStrategy({ amount: 100, riskLevel: 'low', numVaults: 1 }),
      new Promise((resolve) => setTimeout(() => resolve('timeout'), 100)),
    ])

    expect(result).not.toBe('timeout')
    expect(result.selected_vaults).toHaveLength(1)
  })
})
