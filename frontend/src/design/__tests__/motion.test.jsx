// @vitest-environment jsdom
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const here = path.dirname(fileURLToPath(import.meta.url))

// ---------------------------------------------------------------------------------------------
// My Money Task 14 (Pocket Crew redesign, Wave 6 snapshot freeze), Step 3: "values never count,
// pulse, bounce, or loop". jsdom cannot measure a real animation (it reports `animationName:
// "none"` for the shorthand regardless of what's declared, and computes no geometry at all --
// this project's own recurring lesson, most recently Strategy Task 14's binding constraint 5), so
// what CAN be proven here, honestly, is absence by construction: none of the six My Money
// components (MyMoneyRoute.test.jsx's own rejection-checklist item 6 already source-scans these
// same seven files for a literal `style=`/`animation` substring -- this is a DIFFERENT, narrower
// scan for the one animation utility this codebase actually shipped, `useCountUp`, which an
// `import { useCountUp } from '../../motion.js'` line would not trip: it contains neither
// substring) ever imports a counting/staggered-reveal helper, and none declares its own frame
// timer. The real-Chromium half of Step 3 (dialog/disclosure transitions instant under reduced
// motion, the agent-network graph actually halting when its disclosure closes) is covered in
// e2e/pocket-crew.visual.spec.js, which alone can measure it.
describe('My Money -- no component in this surface animates a value (Step 3)', () => {
  const MONEY_DIR = path.resolve(here, '../../components/money')
  const FILES = [
    'MyMoneyRoute.jsx',
    'MoneyHero.jsx',
    'PositionList.jsx',
    'AgentTeam.jsx',
    'VaultProtection.jsx',
    'HowMoneyWorks.jsx',
    'TechnicalMoneyDetails.jsx',
  ]

  it('no file imports useCountUp/riseDelay from motion.js', () => {
    for (const file of FILES) {
      const source = fs.readFileSync(path.join(MONEY_DIR, file), 'utf8')
      expect(source, `${file} must not import from motion.js`).not.toMatch(
        /from ['"].*\/motion\.js['"]/
      )
      expect(source, `${file} must not call useCountUp`).not.toMatch(/useCountUp/)
    }
  })

  it('no file declares its own frame/interval timer for a value', () => {
    for (const file of FILES) {
      const source = fs.readFileSync(path.join(MONEY_DIR, file), 'utf8')
      expect(
        source,
        `${file} must not call setInterval/setTimeout/requestAnimationFrame`
      ).not.toMatch(/setInterval|setTimeout|requestAnimationFrame/)
    }
  })
})
