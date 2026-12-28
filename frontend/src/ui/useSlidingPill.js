// One pill that slides between the choices of a segmented control or a nav, instead of each choice
// fading its own background. The pill itself is the container's ::before (see vf-motion.css); this
// hook only measures the active child and writes its box as CSS variables.
import { useLayoutEffect } from 'react'

function place(container, active, state) {
  if (!active || active.offsetWidth === 0) {
    container.dataset.pill = 'off'
    return
  }
  const vars = {
    '--pill-x': `${active.offsetLeft}px`,
    '--pill-y': `${active.offsetTop}px`,
    '--pill-w': `${active.offsetWidth}px`,
    '--pill-h': `${active.offsetHeight}px`,
  }
  for (const [name, value] of Object.entries(vars)) container.style.setProperty(name, value)
  container.dataset.pill = state
}

// `activeKey` changes when the choice changes; `selector` finds the active child.
export function useSlidingPill(ref, activeKey, selector) {
  useLayoutEffect(() => {
    const container = ref.current
    if (!container) return undefined
    const active = () => container.querySelector(selector)
    // The first placement must not animate from the corner; later ones slide.
    const wasPlaced = container.dataset.pill === 'on' || container.dataset.pill === 'still'
    // Any data-pill value makes the container the offset parent, so set one before measuring.
    if (!container.dataset.pill) container.dataset.pill = 'off'
    const current = active()
    place(container, current, wasPlaced ? 'on' : 'still')

    let cancelled = false
    const sync = () => {
      if (!cancelled) place(container, active(), 'still')
    }

    let observer
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(sync)
      observer.observe(container)
      if (current) observer.observe(current)
    }
    if (typeof document !== 'undefined' && document.fonts?.ready) {
      document.fonts.ready.then(sync)
    }
    return () => {
      cancelled = true
      observer?.disconnect()
    }
  }, [ref, activeKey, selector])
}
