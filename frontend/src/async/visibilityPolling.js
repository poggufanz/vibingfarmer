/**
 * Visibility-aware polling for read-only UI refreshes.
 *
 * - Does not tick while the document is hidden (clears the interval on hide).
 * - Returning to visible restarts the interval AND performs exactly one immediate read.
 * - Never overlaps runs: a tick that fires while the previous run is still pending is skipped;
 *   a resume-due run is queued once and executed after the in-flight read settles.
 * - A rejected run is reported to onError (when supplied) and never stops the loop.
 * - Transactions and signing must NOT use this helper.
 *
 * @param {{
 *   run: () => unknown | Promise<unknown>,
 *   intervalMs: number,
 *   document?: Document,
 *   schedule?: (callback: () => void, intervalMs: number) => unknown,
 *   cancel?: (handle: unknown) => void,
 *   onError?: (error: unknown) => void,
 *   immediate?: boolean,
 *   pauseWhenHidden?: boolean,
 * }} options
 * @returns {() => void} stop function
 */
export function startVisibilityPolling({
  run,
  intervalMs,
  document: doc = globalThis.document,
  schedule = globalThis.setInterval,
  cancel = globalThis.clearInterval,
  onError,
  immediate = false,
  pauseWhenHidden = true,
} = {}) {
  if (typeof run !== 'function') throw new TypeError('run must be a function')
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new TypeError('intervalMs must be a finite positive number')
  }

  const isHidden = () => {
    try {
      return doc?.visibilityState === 'hidden' || doc?.hidden === true
    } catch {
      return false
    }
  }

  let stopped = false
  let timer = null
  let inFlight = false
  let resumeQueued = false

  const shouldPause = () => pauseWhenHidden && isHidden()

  const reportError = (error) => {
    if (typeof onError !== 'function') return
    try {
      onError(error)
    } catch {
      // Error reporting must never break the polling loop.
    }
  }

  const settle = () => {
    inFlight = false
    if (stopped) return
    if (resumeQueued) {
      resumeQueued = false
      if (!shouldPause()) invoke()
    }
  }

  function invoke() {
    if (stopped || shouldPause() || inFlight) return
    inFlight = true
    let result
    try {
      result = run()
    } catch (error) {
      inFlight = false
      reportError(error)
      return
    }
    if (result && typeof result.then === 'function') {
      Promise.resolve(result).then(
        () => settle(),
        (error) => {
          reportError(error)
          settle()
        }
      )
    } else {
      inFlight = false
    }
  }

  const startTimer = () => {
    if (stopped || timer != null || shouldPause()) return
    timer = schedule(() => {
      if (!shouldPause()) invoke()
    }, intervalMs)
  }

  const stopTimer = () => {
    if (timer == null) return
    cancel(timer)
    timer = null
  }

  const onVisibilityChange = () => {
    if (stopped) return
    if (isHidden()) {
      stopTimer()
      resumeQueued = false
      return
    }
    startTimer()
    if (inFlight) resumeQueued = true
    else invoke()
  }

  const listensForVisibility = pauseWhenHidden
  if (listensForVisibility) doc?.addEventListener?.('visibilitychange', onVisibilityChange)
  startTimer()
  if (immediate && !shouldPause()) invoke()

  return () => {
    stopped = true
    stopTimer()
    resumeQueued = false
    if (listensForVisibility) doc?.removeEventListener?.('visibilitychange', onVisibilityChange)
  }
}
