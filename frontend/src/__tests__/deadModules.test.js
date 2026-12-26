// Guards that frontend production entries do not retain unreachable dead modules.
import { describe, it, expect } from 'vitest'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const FRONTEND_ROOT = fileURLToPath(new URL('../../', import.meta.url))

const REMOVED_MODULES = [
  'src/design/ui.js',
  'src/design/motion.js',
  'src/screens/Farm.jsx',
  'src/secondary/routeManifest.js',
  'src/skills/skills.jsx',
  'src/components/SkillDetailModal.jsx',
  'src/components/SkillEditModal.jsx',
  'src/skills/skills.js',
  'src/skills/vault-advisor.md',
  'src/strategy/eligibilitySentence.js',
  'src/strategy/keyStore.js',
  'src/money/riskWatchStore.js',
  'src/onramp/OnRamp.js',
  'src/onramp/OnRampButton.jsx',
  'src/onramp/coinbase.js',
  'src/onramp/transak.js',
  'src/wallet/passkeyStellar.js',
]

describe('unreachable frontend modules removed', () => {
  it.each(REMOVED_MODULES)('%s does not exist', (relativePath) => {
    expect(existsSync(`${FRONTEND_ROOT}${relativePath}`)).toBe(false)
  })
})
