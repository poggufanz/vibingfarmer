/* @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createScene } from '../scene.js'

function makeFakePixi() {
  const particleContainers = []
  class Container {
    constructor() {
      this.children = []
      this.scale = { set: vi.fn() }
      this.position = { set: vi.fn() }
      this.alpha = 1
    }
    addChild(...children) {
      this.children.push(...children)
    }
    on() {}
  }
  class Sprite extends Container {
    constructor(options) {
      super()
      Object.assign(this, options)
      this.tint = 0
    }
  }
  class Text extends Container {
    constructor(options) {
      super()
      Object.assign(this, options)
      this.anchor = { set: vi.fn() }
      this.alpha = 1
    }
  }
  class Graphics extends Container {
    clear() {
      return this
    }
    circle() {
      return this
    }
    fill() {
      return this
    }
    stroke() {
      return this
    }
    moveTo() {
      return this
    }
    quadraticCurveTo() {
      return this
    }
  }
  class Particle {
    constructor(options) {
      Object.assign(this, options)
    }
  }
  class ParticleContainer extends Container {
    constructor(options) {
      super()
      Object.assign(this, options)
      this.particles = []
      particleContainers.push(this)
    }
    addParticle(particle) {
      this.particles.push(particle)
    }
    update() {}
  }
  class Circle {
    constructor(radius) {
      this.radius = radius
    }
  }
  class Rectangle {
    constructor(x, y, width, height) {
      Object.assign(this, { x, y, width, height })
    }
  }
  const PIXI = {
    Container,
    Sprite,
    Text,
    Graphics,
    Particle,
    ParticleContainer,
    Circle,
    Rectangle,
    Texture: { from: vi.fn(() => ({})) },
  }
  return { PIXI, particleContainers }
}

function makeApp() {
  const ticks = new Set()
  return {
    screen: { width: 480, height: 320 },
    stage: {
      children: [],
      addChild(...children) {
        this.children.push(...children)
      },
    },
    ticker: {
      add(fn) {
        ticks.add(fn)
      },
      remove(fn) {
        ticks.delete(fn)
      },
    },
    runTick() {
      for (const fn of ticks) fn({ deltaMS: 16.67, deltaTime: 1 })
    },
  }
}

const DATA = {
  nodes: [
    { id: 'worker-1', name: 'Worker', kind: 'worker', agentId: 'worker-1' },
    { id: 'vault', name: 'Vault', kind: 'vault' },
  ],
  links: [{ source: 'worker-1', target: 'vault' }],
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('createScene reduced-motion toggle', () => {
  it('drops reduced-motion seed particles when reduced motion is turned off', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.99)
    const canvasProto = HTMLCanvasElement.prototype
    vi.spyOn(canvasProto, 'getContext').mockReturnValue({
      createRadialGradient: () => ({ addColorStop() {} }),
      fillRect() {},
      set fillStyle(_value) {},
    })

    const { PIXI, particleContainers } = makeFakePixi()
    const app = makeApp()
    const scene = createScene(PIXI, app, {
      data: DATA,
      execMap: {},
      paletteIsLight: false,
      reducedMotion: true,
    })
    const currentParticles = particleContainers[1].particles
    const visibleCount = () => currentParticles.filter((p) => p.alpha > 0).length

    app.runTick()
    expect(visibleCount()).toBeGreaterThan(0)

    scene.setReduced(false)
    app.runTick()

    expect(visibleCount()).toBe(0)
  })
})
