import { readLivePool } from './observationChain.js'
import { getReferencePrice, getTypedNews } from './observationExternal.js'

export const OBSERVATION_DEADLINE_MS = 7500
const CACHE_ORIGIN = 'https://vibing-farmer.pages.dev'

// One timer covers D1, RPC, external fetches, parsing and cache I/O.
// D1 and Cache API calls may finish after abort. Never consume their late results.
export function createObservationDeadline() {
  const controller = new AbortController()
  const { signal } = controller
  const expired = new Promise((resolve) => signal.addEventListener('abort', () => resolve(null)))
  const timer = setTimeout(() => controller.abort(), OBSERVATION_DEADLINE_MS)
  const bounded = async (fn) => {
    signal.throwIfAborted()
    const result = await Promise.race([expired, fn()])
    signal.throwIfAborted()
    return result
  }
  const finish = () => {
    clearTimeout(timer)
    controller.abort()
  }
  return { signal, bounded, finish }
}

export async function collectObservation({
  deadline = createObservationDeadline(),
  store,
  network,
  pool,
  vault,
  now,
  observedAt,
  rpcUrl,
  fetchImpl,
  cache,
  apiKey,
  waitUntil,
  readPool = readLivePool,
}) {
  const { signal, bounded, finish } = deadline
  const shared = {
    now,
    signal,
    fetchImpl,
    origin: CACHE_ORIGIN,
    cache: cache && {
      match: (key) => bounded(() => cache.match(key, { signal })),
      put: (key, response) => bounded(() => cache.put(key, response, { signal })),
    },
  }
  let background = false
  try {
    const snapshots = bounded(() =>
      store.getLatestPoolSnapshots({ network, pool, vault, limit: 2, signal, observedAt })
    ).catch(() => null)
    const poolOptions = { rpcUrl, network, pool, vault, fetchImpl, signal, now }
    // Native RPC attempts race the shared signal individually. Racing the aggregate
    // would discard completed fields while aborted attempts settle to null.
    // Custom readers may ignore cancellation and still need an outer bound.
    const chain = (
      readPool === readLivePool ? readLivePool(poolOptions) : bounded(() => readPool(poolOptions))
    ).catch(() => null)
    const prices = bounded(() => getReferencePrice(shared)).catch(() => null)
    let news = null
    // Capture only news already available when pool evidence is ready.
    const refresh = bounded(() => getTypedNews({ ...shared, apiKey }))
      .then((value) => {
        news = value
      })
      .catch(() => {})
    const [rows, live] = await Promise.all([snapshots, chain])
    const reference = live?.oracle ? await prices : null
    // Pages may finish a cache refresh after responding, within the same timer.
    if (!news && waitUntil && apiKey && !signal.aborted) {
      waitUntil(refresh.finally(finish))
      background = true
    }
    return { rows, live, reference, news }
  } finally {
    if (!background) finish()
  }
}
