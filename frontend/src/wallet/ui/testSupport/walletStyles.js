import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect } from 'vitest'
import { buildHarnessHtml, launchRealChromium } from './sweep320.js'

// popup.html supplies the stylesheet. Serializing React's container omits it.
export function withPopupStyles(states) {
  const here = dirname(fileURLToPath(import.meta.url))
  const walletCss = readFileSync(resolve(here, '../../../../extension/wallet.css'), 'utf8')
  return states.map(([label, html]) => [label, `<style>${walletCss}</style>${html}`])
}

export async function checkWalletStyles(states, { critical = () => true, inspect } = {}) {
  const browser = await launchRealChromium()
  try {
    const page = await browser.newPage()
    for (const [label, html] of states) {
      await page.setContent(buildHarnessHtml(html))
      const { monoCopy, animations } = await page.evaluate(() => {
        const elements = Array.from(document.querySelectorAll('*'))
        // A sentence can share its parent with a technical address or an icon.
        const monoCopy = elements
          .filter((el) => !el.closest('.pc-technical, code, pre, style, script'))
          .filter((el) =>
            [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.data.trim())
          )
          .filter((el) => /jetbrains mono/i.test(getComputedStyle(el).fontFamily))
          .map((el) => el.textContent.trim().slice(0, 60))
        const animations = elements
          .map((el) => getComputedStyle(el).animationName)
          .filter((name) => name && name !== 'none')
        return { monoCopy, animations }
      })
      expect(monoCopy, `${label}: friendly copy in monospace`).toEqual([])
      if (critical(label)) expect(animations, `${label}: critical view motion`).toEqual([])
      await inspect?.(page, label)
    }
  } finally {
    await browser.close()
  }
}
