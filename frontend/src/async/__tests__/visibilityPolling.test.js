import { describe, expect, it, vi } from 'vitest'
import { startVisibilityPolling } from '../visibilityPolling.js'

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeDocument() {
  const listeners = new Set()
  return {
    visibilityState: 'visible',
    hidden: false,
    addEventListener(type, listener) {
      if (type === 'visibilitychange') listeners.add(listener)
    },
    removeEventListener(type, listener) {
      if (type === 'visibilitychange') listeners.delete(listener)
    },
    setVisibility(state) {
      this.visibilityState = state
      this.hidden = state === 'hidden'
      for (const listener of [...listeners]) listener()
    },
    listenerCount() {
      return listeners.size
    },
  }
}

function makeScheduler() {
  const timers = new Map()
  let nextId = 1
  return {
    schedule: vi.fn((callback, intervalMs) => {
      const id = nextId++
      timers.set(id, { callback, intervalMs })
      return id
    }),
    cancel: vi.fn((id) => {
      timers.delete(id)
    }),
    tickAll() {
      for (const timer of [...timers.values()]) timer.callback()
    },
    intervals() {
      return [...timers.values()].map((timer) => timer.intervalMs)
    },
    count() {
      return timers.size
    },
  }
}

describe('startVisibilityPolling', () => {
  it('pauses intervals while hidden and runs once immediately on returning visible', async () => {
    const doc = makeDocument()
    const scheduler = makeScheduler()
    const run = vi.fn(async () => {})
    const stop = startVisibilityPolling({
      run,
      intervalMs: 30_000,
      document: doc,
      schedule: scheduler.schedule,
      cancel: scheduler.cancel,
    })

    expect(scheduler.intervals()).toEqual([30_000])
    scheduler.tickAll()
    await Promise.resolve()
    expect(run).toHaveBeenCalledTimes(1)

    doc.setVisibility('hidden')
    expect(scheduler.count()).toBe(0)
    scheduler.tickAll()
    expect(run).toHaveBeenCalledTimes(1)

    doc.setVisibility('visible')
    expect(scheduler.intervals()).toEqual([30_000])
    await Promise.resolve()
    expect(run).toHaveBeenCalledTimes(2)

    scheduler.tickAll()
    await Promise.resolve()
    expect(run).toHaveBeenCalledTimes(3)
    stop()
  })

  it('never overlaps runs when the previous read is still pending', async () => {
    const doc = makeDocument()
    const scheduler = makeScheduler()
    const gate = deferred()
    const run = vi.fn(() => gate.promise)
    const stop = startVisibilityPolling({
      run,
      intervalMs: 15_000,
      document: doc,
      schedule: scheduler.schedule,
      cancel: scheduler.cancel,
    })

    scheduler.tickAll()
    scheduler.tickAll()
    scheduler.tickAll()
    expect(run).toHaveBeenCalledTimes(1)

    gate.resolve()
    await Promise.resolve()
    await Promise.resolve()
    scheduler.tickAll()
    expect(run).toHaveBeenCalledTimes(2)
    stop()
  })

  it('queues exactly one visible-resume read when visibility returns mid-flight', async () => {
    const doc = makeDocument()
    const scheduler = makeScheduler()
    const gates = [deferred(), deferred()]
    const run = vi.fn(() => gates[run.mock.calls.length - 1].promise)
    const stop = startVisibilityPolling({
      run,
      intervalMs: 60_000,
      document: doc,
      schedule: scheduler.schedule,
      cancel: scheduler.cancel,
    })

    scheduler.tickAll()
    expect(run).toHaveBeenCalledTimes(1)
    doc.setVisibility('hidden')
    doc.setVisibility('visible')
    doc.setVisibility('hidden')
    doc.setVisibility('visible')
    expect(run).toHaveBeenCalledTimes(1)

    gates[0].resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(run).toHaveBeenCalledTimes(2)
    gates[1].resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(run).toHaveBeenCalledTimes(2)
    stop()
  })

  it('contains a rejected read and keeps polling after the failure', async () => {
    const doc = makeDocument()
    const scheduler = makeScheduler()
    const onError = vi.fn()
    const run = vi
      .fn()
      .mockRejectedValueOnce(new Error('rpc down'))
      .mockResolvedValueOnce(undefined)
    const stop = startVisibilityPolling({
      run,
      intervalMs: 15_000,
      document: doc,
      schedule: scheduler.schedule,
      cancel: scheduler.cancel,
      onError,
    })

    scheduler.tickAll()
    await Promise.resolve()
    await Promise.resolve()
    expect(onError).toHaveBeenCalledTimes(1)

    scheduler.tickAll()
    await Promise.resolve()
    expect(run).toHaveBeenCalledTimes(2)
    expect(scheduler.count()).toBe(1)
    stop()
  })

  it('runs the immediate initial read through the same overlap guard', async () => {
    const doc = makeDocument()
    const scheduler = makeScheduler()
    const gate = deferred()
    const run = vi.fn(() => gate.promise)
    const stop = startVisibilityPolling({
      run,
      intervalMs: 30_000,
      document: doc,
      schedule: scheduler.schedule,
      cancel: scheduler.cancel,
      immediate: true,
    })

    expect(run).toHaveBeenCalledTimes(1)
    scheduler.tickAll()
    expect(run).toHaveBeenCalledTimes(1)
    gate.resolve()
    await Promise.resolve()
    await Promise.resolve()
    scheduler.tickAll()
    expect(run).toHaveBeenCalledTimes(2)
    stop()
  })

  it('skips the immediate read when paused hidden and runs it once on visible', async () => {
    const doc = makeDocument()
    doc.setVisibility('hidden')
    const scheduler = makeScheduler()
    const run = vi.fn(async () => {})
    const stop = startVisibilityPolling({
      run,
      intervalMs: 30_000,
      document: doc,
      schedule: scheduler.schedule,
      cancel: scheduler.cancel,
      immediate: true,
    })

    expect(run).not.toHaveBeenCalled()
    expect(scheduler.count()).toBe(0)
    doc.setVisibility('visible')
    await Promise.resolve()
    expect(run).toHaveBeenCalledTimes(1)
    expect(scheduler.count()).toBe(1)
    stop()
  })

  it('keeps always-on polling running while hidden when pauseWhenHidden is false', async () => {
    const doc = makeDocument()
    doc.setVisibility('hidden')
    const scheduler = makeScheduler()
    const gate = deferred()
    const run = vi.fn(() => gate.promise)
    const stop = startVisibilityPolling({
      run,
      intervalMs: 15_000,
      document: doc,
      schedule: scheduler.schedule,
      cancel: scheduler.cancel,
      immediate: true,
      pauseWhenHidden: false,
    })

    expect(run).toHaveBeenCalledTimes(1)
    expect(scheduler.intervals()).toEqual([15_000])
    scheduler.tickAll()
    expect(run).toHaveBeenCalledTimes(1)
    gate.resolve()
    await Promise.resolve()
    await Promise.resolve()
    doc.setVisibility('visible')
    scheduler.tickAll()
    expect(run).toHaveBeenCalledTimes(2)
    stop()
  })

  it('stops the interval and removes the visibility listener', () => {
    const doc = makeDocument()
    const scheduler = makeScheduler()
    const run = vi.fn(async () => {})
    const stop = startVisibilityPolling({
      run,
      intervalMs: 30_000,
      document: doc,
      schedule: scheduler.schedule,
      cancel: scheduler.cancel,
    })

    expect(doc.listenerCount()).toBe(1)
    stop()
    expect(scheduler.cancel).toHaveBeenCalled()
    expect(doc.listenerCount()).toBe(0)
    doc.setVisibility('visible')
    scheduler.tickAll()
    expect(run).not.toHaveBeenCalled()
  })

  it('does not schedule while hidden at startup', () => {
    const doc = makeDocument()
    doc.setVisibility('hidden')
    const scheduler = makeScheduler()
    const run = vi.fn(async () => {})
    const stop = startVisibilityPolling({
      run,
      intervalMs: 30_000,
      document: doc,
      schedule: scheduler.schedule,
      cancel: scheduler.cancel,
    })

    expect(scheduler.count()).toBe(0)
    doc.setVisibility('visible')
    expect(scheduler.count()).toBe(1)
    expect(run).toHaveBeenCalledTimes(1)
    stop()
  })
})
