import './dev/chromeShim.js'
import { Buffer } from 'buffer'
import React from 'react'
import ReactDOM from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import '@fontsource-variable/geist'
import '@fontsource-variable/hanken-grotesk'
import '@fontsource-variable/jetbrains-mono'
import '@fontsource-variable/newsreader'
import '../style.css'
import './design/pocket-crew.css'
import './design/vf-soft.css'
import './design/vf-soft-routes.css'
import './design/vf-soft-screens.css'
import './ui/ui.css'
import './design/vf-motion.css'
import App from './app.jsx'
import { ErrorBoundary } from './components/ErrorBoundary.jsx'

// @zerodev/webauthn-key's toWebAuthnKey uses the Node `Buffer` global after the passkey
// register/verify round-trip; Vite ships no Buffer shim, so without this the Base passkey
// onboarding dies right after ZeroDev verifies the credential. The `buffer` package already
// ships transitively; only the global needs wiring.
if (typeof globalThis.Buffer === 'undefined') globalThis.Buffer = Buffer

// DEV-only escape hatch for scripts/smoke-mandate.mjs (out-of-policy dispatch scenarios) — see
// src/dev/devDispatch.js. `import.meta.env.DEV` is a build-time constant, so Rollup dead-code
// eliminates this whole branch (and the dynamic import target) from production output; verified
// by scripts/assert-no-dev-dispatch.mjs, wired as the `postbuild` npm hook.
if (import.meta.env.DEV) {
  import('./dev/devDispatch.js').catch(() => {})
}

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <ErrorBoundary>
      <BrowserRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <App />
      </BrowserRouter>
    </ErrorBoundary>
  </React.StrictMode>
)
