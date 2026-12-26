// Hiding overflow on the parent can conceal a child outside the viewport from scrollWidth.
import { describe, expect, it } from 'vitest'
import { sweep320 } from '../sweep320.js'

const BOX_OPEN = '<div style="width:320px;box-sizing:border-box;overflow-x:hidden;padding:8px">'
const BOX_CLOSE = '</div>'

// Mechanism 1: a .pc-button-shaped element (white-space: nowrap + min-width: max-content) with a
// long, unbreakable label.
function buttonFixture({ injectLongLabel }) {
  const label = injectLongLabel
    ? 'ThisIsAnExtremelyLongUnbreakableButtonLabelInjectedByTheMutation'
    : 'Approve'
  return `${BOX_OPEN}<button style="display:inline-flex;white-space:nowrap;min-width:max-content;height:48px;padding:0 24px;border:1px solid transparent;">${label}</button>${BOX_CLOSE}`
}

// Mechanism 2: a raw technical string (address/hash shape) with no word-break rule, inside a
// CSS-grid parent -- the actual shape of the historical bug (WalletShell.jsx's own header:
// ".pc-wallet-main/.pc-wallet-shell have no explicit column track" -- a CSS grid's implicit
// column genuinely sizes to its content's min-content width, which grows the GRID CONTAINER's own
// layout box, unlike a plain block box wrapping unbreakable text (which clips invisibly without
// changing any element's own boundingClientRect). A grid parent is what makes this mutation
// observable via getBoundingClientRect at all, exactly reproducing why the real bug escaped a
// naive box model and needed real layout to catch.
function addressFixture({ injectUntruncatedAddress }) {
  const address = 'GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVWXY'
  const wordBreak = injectUntruncatedAddress ? '' : 'overflow-wrap:anywhere;word-break:break-all;'
  return `${BOX_OPEN}<div style="display:grid;"><span style="font-family:monospace;${wordBreak}">${address}</span></div>${BOX_CLOSE}`
}

describe('sweep320 detects clipped content inside a fixed-width container', () => {
  it('fits a short button and a wrapping address', async () => {
    await sweep320([
      ['button', buttonFixture({ injectLongLabel: false })],
      ['address', addressFixture({ injectUntruncatedAddress: false })],
    ])
  }, 60000)

  it.each([
    ['unbreakable button', buttonFixture({ injectLongLabel: true })],
    ['unwrapped address', addressFixture({ injectUntruncatedAddress: true })],
  ])(
    'rejects a clipped %s',
    async (label, html) => {
      await expect(sweep320([[label, html]])).rejects.toThrow(/widest element right edge/)
    },
    60000
  )
})
