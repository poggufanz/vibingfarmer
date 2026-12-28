import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import aiProxy from './api/ai.js'
import searchProxy from './api/search.js'
import stellarRelayProxy from './api/stellar-relay.js'
import faucetProxy from './api/faucet.js'
import vfRouter from './api/vf/_router.js'
import onrampSessionProxy from './api/onramp-session.js'
import vfCrossProxy from './api/vf-cross.js'
import { withJsonBody } from './api/_viteAdapter.js'
import agentIndexViteUnavailable from './api/agent-index-vite-unavailable.js'
import harnessRoute from './api/harness.js'

const vfCrossViteProxy = withJsonBody(vfCrossProxy)
const vfViteProxy = withJsonBody(vfRouter)
const aiViteProxy = withJsonBody(aiProxy)
const searchViteProxy = withJsonBody(searchProxy)
const stellarRelayViteProxy = withJsonBody(stellarRelayProxy)
const faucetViteProxy = withJsonBody(faucetProxy)
const onrampSessionViteProxy = withJsonBody(onrampSessionProxy)
const harnessViteProxy = withJsonBody(harnessRoute)

// Connect strips the mounted `/api/agent-index` prefix before invoking this middleware. The
// browser imports the pure recovery decision module at `/api/agent-index/recovery.js`, so allow
// only that exact GET path (plus Vite's cache-busting query) to continue into Vite's transform
// pipeline. Every other Agent Index request remains fail-closed at the generic 503 handler,
// including arbitrary `.js`-looking paths.
function agentIndexViteUnavailableMiddleware(req, res, next) {
  const requestUrl = typeof req?.url === 'string' ? req.url : ''
  const requestPath = requestUrl.split('?', 1)[0]
  if (req?.method === 'GET' && requestPath === '/recovery.js' && typeof next === 'function') {
    return next()
  }
  return agentIndexViteUnavailable(req, res, next)
}

// Repo root (parent of frontend/) — needed below so the dev server's fs.allow boundary covers
// frontend/src/stellar/vaultReads.js's cross-package import of keeper/src/apr.js.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// ponytail: the newest reachable git tag IS the version — no version field to hand-edit, no
// release bot. `git tag vX.Y.Z-beta` is the single bump. Shallow clones and tarball builds have
// no tags, so fall back to 'dev' rather than baking a stale literal (CI must checkout with
// fetch-depth: 0, see .github/workflows/frontend.yml). Upgrade path: if release notes ever need
// generating too, add release-please — the commits are already Conventional Commits.
const appVersion = (() => {
  try {
    return execFileSync('git', ['describe', '--tags', '--abbrev=0'], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
    })
      .trim()
      .replace(/^v/, '')
  } catch {
    return 'dev'
  }
})()

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '') // all vars (incl. non-VITE server-side)
  const passthrough = [
    'DEEPSEEK_API_KEY',
    'TAVILY_API_KEY',
    'ALLOWED_ORIGIN',
    'ALLOWED_EXTENSION_ORIGINS',
    'NODE_ENV',
    'TRUST_PROXY_HOPS',
    'RELAYER_ORIGIN',
    'RELAYER_PROXY_KEY',
  ]
  for (const key of passthrough) {
    if (env[key]) process.env[key] = env[key]
  }

  // Soroban gasless relay (sub-project 2) — server-side only, never in the client bundle.
  if (env.STELLAR_RELAYER_SECRET) process.env.STELLAR_RELAYER_SECRET = env.STELLAR_RELAYER_SECRET
  if (env.SOROBAN_RPC_URL) process.env.SOROBAN_RPC_URL = env.SOROBAN_RPC_URL
  if (env.STELLAR_NETWORK_PASSPHRASE)
    process.env.STELLAR_NETWORK_PASSPHRASE = env.STELLAR_NETWORK_PASSPHRASE
  if (env.SOROBAN_VAULT_ADDRESS) process.env.SOROBAN_VAULT_ADDRESS = env.SOROBAN_VAULT_ADDRESS
  if (env.SOROBAN_POOL_ADDRESSES) process.env.SOROBAN_POOL_ADDRESSES = env.SOROBAN_POOL_ADDRESSES
  if (env.VF_FAUCET_SECRET) process.env.VF_FAUCET_SECRET = env.VF_FAUCET_SECRET
  if (env.SOROBAN_TOKEN_ADDRESS) process.env.SOROBAN_TOKEN_ADDRESS = env.SOROBAN_TOKEN_ADDRESS
  if (env.SOROBAN_AGENT_ALLOWLIST) process.env.SOROBAN_AGENT_ALLOWLIST = env.SOROBAN_AGENT_ALLOWLIST
  // funding_router (single-signature grant) — the relay guard allowlists grant/pull on this address only.
  // Fail-closed if absent: without the passthrough the dev-server relay refuses every router call.
  if (env.SOROBAN_ROUTER_ADDRESS) process.env.SOROBAN_ROUTER_ADDRESS = env.SOROBAN_ROUTER_ADDRESS
  // Dual-support CSV lists (grant-covers-burn, Task 8) + the CCTP messenger gate — same
  // fail-closed passthrough discipline as the single-value vars above. Cloudflare Pages
  // (_pagesAdapter.js) already forwards ALL context.env keys unconditionally; only this
  // hand-rolled `vite dev` allowlist needed the three new keys added.
  if (env.SOROBAN_ROUTER_ADDRESSES)
    process.env.SOROBAN_ROUTER_ADDRESSES = env.SOROBAN_ROUTER_ADDRESSES
  if (env.SOROBAN_AGENT_WASM_HASHES)
    process.env.SOROBAN_AGENT_WASM_HASHES = env.SOROBAN_AGENT_WASM_HASHES
  if (env.SOROBAN_TOKEN_MESSENGER_ADDRESS)
    process.env.SOROBAN_TOKEN_MESSENGER_ADDRESS = env.SOROBAN_TOKEN_MESSENGER_ADDRESS

  // VF API gate (SEP-10 portal + gateway) — server-side only, never in the client bundle.
  if (env.VF_AUTH_SIGNING_KEY) process.env.VF_AUTH_SIGNING_KEY = env.VF_AUTH_SIGNING_KEY
  if (env.VF_JWT_SECRET) process.env.VF_JWT_SECRET = env.VF_JWT_SECRET
  if (env.VF_HOME_DOMAIN) process.env.VF_HOME_DOMAIN = env.VF_HOME_DOMAIN
  if (env.VF_GLOBAL_DAILY_CAP) process.env.VF_GLOBAL_DAILY_CAP = env.VF_GLOBAL_DAILY_CAP
  if (env.VF_VAULT_CATALOG) process.env.VF_VAULT_CATALOG = env.VF_VAULT_CATALOG

  // On-ramp widget (SP4) — server-side only, never in the client bundle.
  if (env.TRANSAK_API_KEY) process.env.TRANSAK_API_KEY = env.TRANSAK_API_KEY
  if (env.TRANSAK_ACCESS_TOKEN) process.env.TRANSAK_ACCESS_TOKEN = env.TRANSAK_ACCESS_TOKEN
  if (env.TRANSAK_ENVIRONMENT) process.env.TRANSAK_ENVIRONMENT = env.TRANSAK_ENVIRONMENT
  if (env.TRANSAK_REFERRER_DOMAIN) process.env.TRANSAK_REFERRER_DOMAIN = env.TRANSAK_REFERRER_DOMAIN

  // `VF_DEV_API_TARGET=https://vibing-farmer.pages.dev` (.env.local) runs the local UI against a
  // deployed backend: every /api call is proxied there instead of the local handlers, so the real
  // relayer secret, D1 and CF-Connecting-IP apply. Origin is rewritten to the target because the
  // deployed CORS allowlist only admits its own origin. `.js` paths stay local: the browser
  // imports pure modules such as /api/agent-index/recovery.js as source.
  const devApiTarget = env.VF_DEV_API_TARGET || ''

  const apiProxyPlugin = {
    name: 'api-proxy',
    configureServer(s) {
      if (devApiTarget) return
      s.middlewares.use('/api/vf-cross', vfCrossViteProxy)
      s.middlewares.use('/api/agent-index', agentIndexViteUnavailableMiddleware)
      s.middlewares.use('/api/harness', harnessViteProxy)
      s.middlewares.use('/api/vf', vfViteProxy)
      s.middlewares.use('/api/ai', aiViteProxy)
      s.middlewares.use('/api/search', searchViteProxy)
      s.middlewares.use('/api/stellar-relay', stellarRelayViteProxy)
      s.middlewares.use('/api/faucet', faucetViteProxy)
      s.middlewares.use('/api/onramp-session', onrampSessionViteProxy)
    },
    configurePreviewServer(s) {
      s.middlewares.use('/api/vf-cross', vfCrossViteProxy)
      s.middlewares.use('/api/agent-index', agentIndexViteUnavailableMiddleware)
      s.middlewares.use('/api/harness', harnessViteProxy)
      s.middlewares.use('/api/vf', vfViteProxy)
      s.middlewares.use('/api/ai', aiViteProxy)
      s.middlewares.use('/api/search', searchViteProxy)
      s.middlewares.use('/api/stellar-relay', stellarRelayViteProxy)
      s.middlewares.use('/api/faucet', faucetViteProxy)
      s.middlewares.use('/api/onramp-session', onrampSessionViteProxy)
    },
  }

  return {
    plugins: [react(), apiProxyPlugin],
    root: '.',
    define: { 'import.meta.env.VITE_APP_VERSION': JSON.stringify(appVersion) },
    build: {
      outDir: 'dist',
      rollupOptions: {
        external: [],
        output: {
          manualChunks(id) {
            if (!id.includes('node_modules')) return
            // Split only the heavy, self-contained motion cluster. The force-graph cluster
            // (react-force-graph -> kapsule -> force-graph -> d3-*) plus React are left to
            // Rollup's automatic chunking: hand-cut 'graph' vs catch-all 'vendor' chunks formed a
            // graph<->vendor import cycle, which crashed at runtime with a TDZ ReferenceError
            // ("Cannot access 'zn' before initialization"). Auto-chunking keeps force-graph in the
            // lazy route chunks that import it and orders initializers correctly.
            if (id.includes('framer-motion')) return 'motion'
            return undefined
          },
        },
      },
    },
    server: {
      proxy: devApiTarget
        ? {
            '/api': {
              target: devApiTarget,
              changeOrigin: true,
              headers: { origin: devApiTarget },
              bypass: (req) => (req.url.split('?', 1)[0].endsWith('.js') ? req.url : undefined),
            },
          }
        : undefined,
      historyApiFallback: true,
      // frontend/src/stellar/vaultReads.js imports keeper/src/apr.js via a relative cross-package
      // path (T2 Fix 3 dedup) — that file lives outside this Vite root ('.' == frontend/), so the
      // default fs.allow boundary 403s it under `vite dev`. Widen to the repo root so /@fs/ can
      // reach it; `vite build` (Rollup) and vitest are unaffected — this only bounds the dev server.
      fs: {
        allow: [repoRoot],
      },
    },
    preview: {
      historyApiFallback: true,
    },
    // Vitest-only env. base/config.js and src/config.js's BASE_POOL_CATALOG fail loudly at module
    // load on a missing 0x address (deliberate — see their docstrings). Tests import those modules
    // statically without real deployments, so provide throwaway placeholder addresses here; a
    // per-test vi.stubEnv still overrides these (config.test.js relies on that). Never used by
    // `vite dev`/`vite build` — this key is read only under vitest.
    test: {
      // Several suites launch Chromium. Bound concurrent browsers on developer machines.
      ...(!process.env.CI && { minWorkers: 1, maxWorkers: 2 }),
      setupFiles: ['./vitest.setup.js'],
      exclude: ['**/node_modules/**', '**/dist/**', '**/e2e/**', '**/*.spec.js'],
      env: {
        VITE_YIELD_ROUTER_ADDRESS: '0x1111111111111111111111111111111111111111',
        VITE_BASE_POOL_1_ADDRESS: '0x1111111111111111111111111111111111111112',
        VITE_BASE_POOL_2_ADDRESS: '0x1111111111111111111111111111111111111113',
        VITE_BASE_POOL_3_ADDRESS: '0x1111111111111111111111111111111111111114',
      },
    },
  }
})
