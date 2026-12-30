import { createRequire } from 'node:module'
import { once } from 'node:events'
import { rpc, Networks, StrKey } from '@stellar/stellar-sdk'
import { createSignerService, signerServer } from './signerService.mjs'
import { liveChain } from './liveChain.mjs'
import { createLiveEngine } from './liveEngine.mjs'
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')
export async function startLive({
  env,
  logger,
  modelAdapter,
  quota,
  observe,
  intervals,
  fetchImpl = fetch,
  server,
  port = 8789,
  host = '0.0.0.0',
}) {
  const base = new URL(env.HARNESS_API_URL.replace(/\/+$/, '') + '/')
  const source = env.RUNNER_SOURCE_ADDRESS
  if (
    !StrKey.isValidEd25519PublicKey(source) ||
    !env.HARNESS_RUNNER_INGEST_SECRET ||
    !env.RUNNER_DB_PATH ||
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    (base.protocol !== 'https:' &&
      !(base.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(base.hostname)))
  )
    throw new Error('Missing runner configuration')
  server ??= new rpc.Server(env.SOROBAN_RPC_URL, { timeout: 10000 })
  if ((await server.getNetwork()).passphrase !== Networks.TESTNET)
    throw new Error('Testnet required')
  const db = new DatabaseSync(env.RUNNER_DB_PATH)
  const service = createSignerService(db, env.RUNNER_SESSION_KEY_ENCRYPTION_KEYS)
  const http = signerServer(service, env.RUNNER_PROXY_KEY)
  const request = async (path, body) => {
    const relay = path === '/api/stellar-relay'
    const response = await fetchImpl(new URL(path, base), {
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
      headers: {
        'content-type': 'application/json',
        ...(relay
          ? { 'x-vf-runner-key': env.RUNNER_PROXY_KEY }
          : { Authorization: 'Bearer ' + env.HARNESS_RUNNER_INGEST_SECRET }),
      },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    })
    const result = await response.json()
    if (relay) {
      const hasHash = typeof result?.hash === 'string' && /^[a-f0-9]{64}$/.test(result.hash)
      if (!response.ok || !hasHash) {
        const error = new Error('Unconfirmed relay request')
        if (
          !hasHash &&
          ((response.status === 403 && result.error === 'Forbidden') ||
            (response.status === 400 && result.code === 'VF_RELAY_REFUSED'))
        )
          error.refused = true
        if (hasHash && result.code === 'VF_SUBMISSION_UNKNOWN') error.relayHash = result.hash
        throw error
      }
    }
    if (!response.ok) throw new Error('Request failed')
    return result
  }
  const chain = liveChain({
    server,
    source,
    service,
    relay: (xdr) => request('/api/stellar-relay', { action: 'submit', xdr }),
  })
  const engine = createLiveEngine({ db, chain, quota, modelAdapter })
  const flush = () =>
    engine.flush(
      async (items) => (await request('runner/live-ingest', { items })).accepted === items.length
    )
  let busy = false
  async function runTickKind(kind) {
    if (busy) return
    busy = true
    try {
      const { grants, sponsor } = await request('runner/grants')
      if (sponsor !== source) throw Error('Sponsor mismatch')
      const trusted = grants.filter(
        (g) =>
          g.router_address === env.HARNESS_ROUTER &&
          g.vault_address === env.SOROBAN_VAULT_ADDRESS &&
          g.token_address === env.HARNESS_TOKEN
      )
      for (const g of trusted) g.configuredGuard = env.HARNESS_GUARD ?? null
      await engine.recoverIncompleteLiveRuns(trusted, observe)
      const key = kind + ':' + Math.floor(Date.now() / intervals[kind])
      for (const g of trusted) {
        try {
          await engine.executeTick(g, key, kind, await observe())
        } catch {
          logger.error('LIVE_TICK_FAILED', { tickKind: kind })
        }
      }
    } catch {
      logger.error('LIVE_RECOVERY_FAILED')
    } finally {
      busy = false
    }
  }
  http.listen(port, host)
  await once(http, 'listening')
  const tasks = {
    entry: () => runTickKind('entry'),
    exit: () => runTickKind('exit'),
    flush: () => flush().catch(() => logger.error('LIVE_FLUSH_FAILED')),
  }
  const timers = Object.entries(tasks).map(([k, task]) => setInterval(task, intervals[k]))
  await tasks.exit()
  return {
    engine,
    http,
    runTickKind,
    runFlushOutbox: flush,
    stop() {
      timers.forEach(clearInterval)
      http.close()
      db.close()
    },
  }
}
