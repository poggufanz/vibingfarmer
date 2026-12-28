import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const here = path.dirname(fileURLToPath(import.meta.url))
const read = (relative) => fs.readFileSync(path.resolve(here, relative), 'utf8')

describe('bundle split contract (Stitch 25)', () => {
  const app = read('../../app.jsx')

  it('lazy-loads non-first route screens instead of importing them eagerly', () => {
    expect(app).toMatch(
      /const StrategyRoute = lazy\([\s\S]*?StrategyRoute\.jsx[\s\S]*?default: m\.StrategyRoute/
    )
    expect(app).toMatch(
      /const RisksPage = lazy\([\s\S]*?RisksPage\.jsx[\s\S]*?default: m\.RisksPage/
    )
    expect(app).toMatch(
      /const CrewRoute = lazy\([\s\S]*?CrewRoute\.jsx[\s\S]*?default: m\.CrewRoute/
    )
    expect(app).toMatch(
      /const HistoryPanel = lazy\(\(\) =>\s*import\('\.\/screens\/HistoryPanel\.jsx'\)\)/
    )
    expect(app).toMatch(
      /const SettingsPage = lazy\(\(\) =>\s*import\('\.\/screens\/SettingsPage\.jsx'\)\)/
    )
    expect(app).toMatch(
      /const VaultDetailPage = lazy\(\(\) =>\s*import\('\.\/screens\/VaultDetailPage\.jsx'\)\)/
    )
    expect(app).toMatch(
      /const TxDetailPage = lazy\(\(\) =>\s*import\('\.\/screens\/TxDetailPage\.jsx'\)\)/
    )
    expect(app).toMatch(
      /const OnboardingFlow = lazy\(\(\) =>\s*import\('\.\/screens\/OnboardingFlow\.jsx'\)\)/
    )
    for (const eager of [
      "import { StrategyRoute } from './components/strategy/StrategyRoute.jsx'",
      "import { RisksPage } from './components/strategy/RisksPage.jsx'",
      "import { CrewRoute } from './components/crew/CrewRoute.jsx'",
      "import OnboardingFlow from './screens/OnboardingFlow.jsx'",
      "import HistoryPanel from './screens/HistoryPanel.jsx'",
      "import SettingsPage from './screens/SettingsPage.jsx'",
      "import VaultDetailPage from './screens/VaultDetailPage.jsx'",
      "import TxDetailPage from './screens/TxDetailPage.jsx'",
    ]) {
      expect(app, `${eager} must not be eager`).not.toContain(eager)
    }
  })

  it('keeps the lazy screens behind ErrorBoundary + Suspense RouteLoading fallbacks', () => {
    expect(app).toMatch(/function LazyScreen\(/)
    expect(app).toMatch(
      /<ErrorBoundary resetKey=\{resetKey\}>[\s\S]*?<Suspense fallback=\{<RouteLoading/
    )
    expect(app).toMatch(
      /<LazyScreen resetKey=\{`\$\{location\.pathname\}:\$\{strategyFlow\.moment\}`\}>\s*\{renderStrategyRoute\(\)\}/
    )
    expect(app).toMatch(/<LazyScreen resetKey=\{location\.pathname\}>\s*<CrewRoute/)
    expect(app).toMatch(
      /<LazyScreen resetKey=\{location\.pathname\}>\s*\{realAddress \? \(\s*<HistoryPanel/
    )
    expect(app).toMatch(/<LazyScreen resetKey=\{location\.pathname\}>\s*<RisksPage/)
    expect(app).toMatch(/<LazyScreen resetKey=\{location\.pathname\}>\s*<VaultDetailPage/)
    expect(app).toMatch(/<LazyScreen resetKey=\{location\.pathname\}>\s*<TxDetailPage/)
  })

  it('lazy-loads the Base/ZeroDev mandate SDK instead of importing it into the entry graph', () => {
    const merge = read('../../orchestrator/mergeFlowHelpers.js')
    expect(merge).not.toMatch(/^import .*wallet\/mandate\.js/m)
    expect(merge).toMatch(/import\(['"]\.\.\/wallet\/mandate\.js['"]\)/)
    const setup = merge.slice(merge.indexOf('export async function setupBaseMandate'))
    const mandateIndex = setup.indexOf("import('../wallet/mandate.js')")
    const ensureIndex = setup.indexOf('await ensureBaseOwner(')
    expect(mandateIndex).toBeGreaterThan(-1)
    expect(ensureIndex).toBeGreaterThan(-1)
    expect(mandateIndex).toBeLessThan(ensureIndex)

    const baseConfig = read('../../base/config.js')
    expect(baseConfig).toMatch(/import \{ getAddress \} from 'viem'/)
    expect(baseConfig).not.toMatch(/keccak_256|function getAddress|const ADDRESS_ASCII/)
    expect(baseConfig).not.toMatch(/from ['"]viem\/chains['"]/)
    expect(baseConfig).not.toMatch(/@zerodev/)
    expect(baseConfig).not.toMatch(/export const BASE_CHAIN\b/)

    const sdkChain = read('../../base/sdkChain.js')
    expect(sdkChain).toMatch(/import \{ baseSepolia \} from 'viem\/chains'/)
    expect(sdkChain).toMatch(/export const BASE_CHAIN = baseSepolia/)
  })
})
