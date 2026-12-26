import { vi } from 'vitest'

// These suites mock the chain and workers. Advance the real dispatch loop's
// relay delays on a test clock, including any gap between legacy workers.
export async function dispatchWithClock(orchestrator, ...args) {
  vi.useFakeTimers()
  try {
    const [result] = await Promise.all([orchestrator.dispatch(...args), vi.runAllTimersAsync()])
    return result
  } finally {
    vi.useRealTimers()
  }
}
