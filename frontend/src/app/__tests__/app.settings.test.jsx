// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Profiler } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { MemoryRouter } from 'react-router-dom'

const grantHarness = vi.hoisted(() => ({
  loadActiveGrant: vi.fn(),
  revokeGrant: vi.fn(),
  clearResume: vi.fn(),
}))

const harness = vi.hoisted(() => ({
  settingsProps: null,
  account: null,
  accountListener: null,
  agentListener: null,
  mandateRecords: new Map(),
  mandateResponses: new Map(),
  getMandateStatus: vi.fn(async () => null),
  checkRelayerHealth: vi.fn(async () => false),
  fastReeval: vi.fn(async () => ({ passed: true, confidence: 0.9 })),
  saveSnapshot: vi.fn(),
}))

const ACCOUNT_A = `G${'A'.repeat(55)}`
const ACCOUNT_B = `G${'B'.repeat(55)}`
const KERNEL_A = '0x1111111111111111111111111111111111111111'
const SESSION_A = '0x2222222222222222222222222222222222222222'
const activeMandateA = {
  version: 3,
  mandateId: 'aa'.repeat(16),
  stellarOwner: ACCOUNT_A,
  kernelAddress: KERNEL_A,
  sessionKeyAddress: SESSION_A,
  relayerOrigin: 'https://relayer.example',
  validUntilSeconds: 1_800_000_000,
  status: 'active',
  bindingId: 'binding-a',
  bindingHash: 'binding-hash-a',
  reasonCodes: [],
  expected: { chainId: 84532 },
  observed: {
    blockNumber: '101',
    blockHash: `0x${'ab'.repeat(32)}`,
    blockTime: 1_700_000_000,
    implementation: '0x3333333333333333333333333333333333333333',
    permission: { digest: 'permission-a' },
    activation: {
      userOpHash: `0x${'33'.repeat(32)}`,
      txHash: `0x${'44'.repeat(32)}`,
      activatedAt: 1_700_000_000,
    },
  },
  checks: {
    chain: true,
    owner: true,
    kernel: true,
    session: true,
    permission: true,
    policy: true,
    binding: true,
    origin: true,
    implementation: true,
    freshness: true,
    reconstruction: true,
    activation: true,
  },
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

vi.mock('../../screens/SettingsPage.jsx', async () => {
  const { createElement } = await import('react')
  return {
    default: (props) => {
      harness.settingsProps = props
      return createElement(
        'output',
        {
          'data-testid': 'settings-seam',
          'data-grant-state': props.grant == null ? 'null' : props.grant.state,
          'data-grant-remaining': props.grant?.remainingUnits ?? '',
          'data-revoke-pending': String(Boolean(props.revokePending)),
          'data-revoke-error': props.revokeError ?? '',
        },
        'settings'
      )
    },
  }
})

vi.mock('../../money/activeGrant.js', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    loadActiveGrant: (...args) => grantHarness.loadActiveGrant(...args),
  }
})

vi.mock('../../stellar/grant.js', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    revokeGrant: (...args) => grantHarness.revokeGrant(...args),
  }
})

vi.mock('../../strategy/sessionResume.js', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    clearResume: (...args) => {
      grantHarness.clearResume(...args)
      return actual.clearResume(...args)
    },
  }
})

vi.mock('../../stellar/index.js', () => ({
  connectActiveAccount: vi.fn(async () => harness.account),
  onActiveAccountChange: vi.fn((listener) => {
    harness.accountListener = listener
    return () => {
      if (harness.accountListener === listener) harness.accountListener = null
    }
  }),
  revokeAgentOnChain: vi.fn(),
  subscribeAgentRevoked: vi.fn(() => () => {}),
}))

vi.mock('../../stellar/vaultReads.js', () => ({
  readTotalShares: vi.fn(async () => 0n),
  readPricePerShare: vi.fn(async () => null),
  readSupplyAprBps: vi.fn(async () => null),
  readLifeboatState: vi.fn(async () => null),
}))

vi.mock('../../stellar/events.js', () => ({
  queryAgentsByOwner: vi.fn(async () => []),
  discoverAgentsFromHorizon: vi.fn(async () => []),
  discoverAgentsFromVault: vi.fn(async () => []),
}))

vi.mock('../../stellar/scopeRehydrate.js', () => ({ rehydrateScopes: vi.fn(async () => []) }))
vi.mock('../../stellar/keeperEvents.js', () => ({ fetchKeeperEvents: vi.fn(async () => []) }))
vi.mock('../../store/positionsStore.js', async (importOriginal) => ({
  ...(await importOriginal()),
  reconcilePositionsFromChain: vi.fn(async () => null),
}))
vi.mock('../../base/dashboardPositions.js', () => ({
  loadDeviceBasePositions: vi.fn(async () => []),
  loadIndexedBasePositions: vi.fn(async () => ({ status: 'empty', accounts: [] })),
}))
vi.mock('../../base/readPositions.js', () => ({ readIdleUsdc: vi.fn() }))
vi.mock('../../money/readOwnerMoney.js', () => ({
  readOwnerMoney: vi.fn(async () => ({ status: 'complete', owner: null, agents: [] })),
  aggregateOwnerPositions: vi.fn(() => []),
}))
vi.mock('../../stellar/ownerDiscovery.js', () => ({ discoverOwnerScopes: vi.fn() }))
vi.mock('../../stellar/partialWithdraw.js', () => ({
  ensureExitSigner: vi.fn(),
  partialWithdraw: vi.fn(),
}))
vi.mock('../../stellar/exit.js', () => ({ sweepAgents: vi.fn() }))
vi.mock('../../base/relayerClient.js', async (importOriginal) => ({
  ...(await importOriginal()),
  // Every call goes through the spy so an assertion can name the exact refresh that made it;
  // the queued per-owner response is applied inside the spy, never as a path around it.
  getMandateStatus: (...args) => harness.getMandateStatus(...args),
}))
vi.mock('../../strategy/mergedCatalog.js', async (importOriginal) => ({
  ...(await importOriginal()),
  checkRelayerHealth: (...args) => harness.checkRelayerHealth(...args),
}))
vi.mock('../../stellar/agentDeposit.js', async (importOriginal) => ({
  ...(await importOriginal()),
  readTokenBalance: vi.fn(async () => 0n),
}))
vi.mock('../../wallet/baseBinding.js', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    readBaseMandate: vi.fn((owner) => harness.mandateRecords.get(owner) || null),
  }
})
vi.mock('../../stellar/agentCreatorManifest.js', () => ({
  isLegacyDirectSetupAllowed: vi.fn(() => false),
}))
vi.mock('../../strategy/vaultFactsLive.js', () => ({ primeVaultFacts: vi.fn(async () => {}) }))
vi.mock('../../strategy/councilReview.js', () => ({
  buildCouncilInput: vi.fn(() => ({})),
  councilReview: vi.fn(async () => ({ verdict: 'keep', resolvedBy: 'test', citedRules: [] })),
  buildDebateInput: vi.fn(() => ({})),
  councilDebate: vi.fn(async () => ({ verdict: 'keep', citedRules: [] })),
}))
vi.mock('../../strategy/councilMonitor.js', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    loadLatestSnapshot: vi.fn(() => null),
    saveSnapshot: (...args) => harness.saveSnapshot(...args),
    fastReeval: (...args) => harness.fastReeval(...args),
  }
})
vi.mock('../../cctp/resumeTransfers.js', () => ({
  resumePendingCctpTransfers: vi.fn(async () => {}),
}))
vi.mock('../../wallet/passkeyBridge.js', async (importOriginal) => ({
  ...(await importOriginal()),
  ensureBaseOwner: vi.fn(),
}))
vi.mock('../../agents/agentController.js', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    startBackgroundAgent: vi.fn(),
    stopBackgroundAgent: vi.fn(),
    onAgentEvent: vi.fn((callback) => {
      harness.agentListener = callback
      return () => {
        if (harness.agentListener === callback) harness.agentListener = null
      }
    }),
  }
})

vi.mock('../../screens/Withdraw.jsx', () => ({ default: () => null }))

import App from '../../app.jsx'
import { SOROBAN_ACTIVE_VAULT_ADDRESS } from '../../stellar/config.js'
import { readLifeboatState, readSupplyAprBps } from '../../stellar/vaultReads.js'
import { discoverOwnerScopes } from '../../stellar/ownerDiscovery.js'
import { loadDeviceBasePositions } from '../../base/dashboardPositions.js'
import { recordCouncilAiAttempt } from '../../strategy/councilMonitor.js'

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('yv_onboarded', 'true')
  localStorage.setItem('yv_skip_landing', 'true')
  harness.settingsProps = null
  harness.accountListener = null
  harness.agentListener = null
  harness.mandateRecords = new Map()
  harness.mandateResponses = new Map()
  harness.getMandateStatus.mockReset().mockImplementation(async (_mandateId, context) => {
    const owner = context?.stellarOwner
    return harness.mandateResponses.has(owner) ? harness.mandateResponses.get(owner) : null
  })
  harness.checkRelayerHealth.mockReset().mockResolvedValue(false)
  grantHarness.loadActiveGrant.mockReset().mockResolvedValue({ state: 'none' })
  grantHarness.revokeGrant.mockReset().mockResolvedValue({ hash: 'HREVOKE', status: 'SUCCESS' })
  grantHarness.clearResume.mockReset()
  harness.fastReeval.mockReset().mockResolvedValue({ passed: true, confidence: 0.9 })
  harness.saveSnapshot.mockReset()
  readLifeboatState.mockReset().mockResolvedValue(null)
  readSupplyAprBps.mockReset().mockResolvedValue(null)
  discoverOwnerScopes.mockReset()
  loadDeviceBasePositions.mockReset().mockResolvedValue([])
  harness.account = {
    version: 1,
    kind: 'G',
    address: ACCOUNT_A,
    connectorId: 'freighter',
    epoch: 9,
  }
})

const GRANT_A = {
  state: 'known',
  remainingUnits: '5000000000',
  decimals: 7,
  tokenSymbol: 'USDC',
  expiryLedger: 5000,
  currentLedger: 2000,
  ledgersLeft: 3000,
  estimatedExpiryMs: Date.UTC(2026, 11, 25, 12, 0, 0),
}

const GRANT_B = {
  ...GRANT_A,
  remainingUnits: '12000000000',
}

const RESUME_SNAPSHOT = {
  stage: 'done',
  amount: '100',
  risk: 'med',
  strategy: {
    generatedBy: 'fallback',
    mdpState: { turbulence: 'normal' },
    agents: [
      {
        id: 'agent-a',
        allocation: 1,
        vault: {
          addr: 'CVAULT',
          name: 'Test Vault',
          protocol: 'Blend',
          apy: '5',
          factSlug: 'blend',
        },
      },
    ],
  },
}

afterEach(() => cleanup())

function renderApp(path = '/settings') {
  return render(
    <MemoryRouter
      initialEntries={[path]}
      future={{ v7_startTransition: true, v7_relativeSplatPath: true }}
    >
      <App />
    </MemoryRouter>
  )
}

describe('App Settings composition seam', () => {
  it('does not push a duplicate worker alert from a stale alert list', async () => {
    localStorage.setItem(
      `yv_positions_${ACCOUNT_A.toLowerCase()}`,
      JSON.stringify({
        [SOROBAN_ACTIVE_VAULT_ADDRESS]: { vaultName: 'V', balance: '1' },
      })
    )
    localStorage.setItem(
      'yv_agent_settings',
      JSON.stringify({ discordWebhookUrl: 'https://discord.example/hook' })
    )
    const fetchSpy = vi.fn(async () => ({ ok: true, json: async () => ({}) }))
    vi.stubGlobal('fetch', fetchSpy)
    try {
      renderApp('/home')
      await waitFor(() => expect(harness.agentListener).toBeTypeOf('function'))
      const event = {
        kind: 'risk_alert',
        severity: 'high',
        reason: 'drawdown_exceeded',
        vaultName: 'V',
        vaultAddress: SOROBAN_ACTIVE_VAULT_ADDRESS,
        searchAnswer: 'drawdown',
        timestamp: 111,
      }
      await act(async () => {
        await harness.agentListener(event)
      })
      const discordCalls = () =>
        fetchSpy.mock.calls.filter(([url]) => String(url).includes('discord.example')).length
      expect(discordCalls()).toBe(1)
      await act(async () => {
        await harness.agentListener({ ...event, timestamp: 222 })
      })
      expect(discordCalls()).toBe(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('shows risk_scan_unavailable without sending Discord or Telegram push notifications', async () => {
    localStorage.setItem(
      `yv_positions_${ACCOUNT_A.toLowerCase()}`,
      JSON.stringify({
        [SOROBAN_ACTIVE_VAULT_ADDRESS]: { vaultName: 'V', balance: '1' },
      })
    )
    localStorage.setItem(
      'yv_agent_settings',
      JSON.stringify({
        discordWebhookUrl: 'https://discord.example/hook',
        telegramToken: 'telegram-token',
        telegramChatId: 'chat-id',
      })
    )
    const fetchSpy = vi.fn(async () => ({ ok: true, json: async () => ({}) }))
    vi.stubGlobal('fetch', fetchSpy)
    try {
      renderApp('/home')
      await waitFor(() => expect(harness.agentListener).toBeTypeOf('function'))
      await act(async () => {
        await harness.agentListener({
          kind: 'risk_scan_unavailable',
          severity: 'unknown',
          scanStatus: 'unavailable',
          vaultName: 'V',
          vaultAddress: SOROBAN_ACTIVE_VAULT_ADDRESS,
          protocol: 'blend-usdc',
          timestamp: 333,
        })
      })
      expect(
        fetchSpy.mock.calls.filter(([url]) =>
          /discord\.example|api\.telegram\.org/.test(String(url))
        )
      ).toHaveLength(0)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('passes the app-owned Base view/status values and guarded refresh to Settings', async () => {
    renderApp('/settings')

    await waitFor(() => expect(harness.settingsProps).not.toBeNull())

    expect(harness.settingsProps).toMatchObject({
      mandateView: null,
      connected: false,
      busy: false,
      error: null,
      onSetup: expect.any(Function),
      onRefresh: expect.any(Function),
    })
    expect(harness.settingsProps).not.toHaveProperty('onRenew')
    expect(harness.settingsProps).not.toHaveProperty('onBaseRevoke')
  })

  it('invokes the guarded refresh with the captured account and ignores stale completion after a switch', async () => {
    renderApp('/settings')

    await waitFor(() => expect(harness.accountListener).toEqual(expect.any(Function)))
    harness.mandateRecords.set(ACCOUNT_A, { mandateId: 'mandate-a', kernelAddress: KERNEL_A })

    await act(async () => {
      harness.accountListener(harness.account)
    })
    await waitFor(() => expect(harness.settingsProps?.connected).toBe(true))

    const pendingA = deferred()
    harness.mandateResponses.set(ACCOUNT_A, pendingA.promise)
    // Drop the mount-time refresh's call so the assertion below can only pass on the call this
    // explicit onRefresh() makes -- otherwise a slow mount lets a stale call satisfy it.
    harness.getMandateStatus.mockClear()
    const refreshPromise = harness.settingsProps.onRefresh()
    await waitFor(() =>
      expect(harness.getMandateStatus).toHaveBeenCalledWith(
        'mandate-a',
        expect.objectContaining({ stellarOwner: ACCOUNT_A, kernelAddress: KERNEL_A })
      )
    )

    await act(async () => {
      harness.accountListener({ ...harness.account, address: ACCOUNT_B, epoch: 10 })
    })
    await waitFor(() => expect(harness.settingsProps?.mandateView?.status).toBe('missing'))

    pendingA.resolve(activeMandateA)
    await expect(refreshPromise).rejects.toMatchObject({ code: 'ACTIVE_ACCOUNT_CHANGED' })
    expect(harness.settingsProps.mandateView?.status).toBe('missing')
    expect(harness.settingsProps.mandateView?.stellarOwner).not.toBe(ACCOUNT_A)
  })

  it('keeps the Settings refresh bridge explicitly bound to the active account seam', async () => {
    const source = await readFile(
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../app.jsx'),
      'utf8'
    )
    expect(source).toMatch(/onRefresh=\{\(\) => refreshBaseView\(activeAccount\)\}/)
    expect(source).not.toMatch(/onRefresh=\{\(\) => refreshBaseView\(\)\}/)
  })

  it('does not mount the Settings Base manager on Home or Crew routes', async () => {
    const home = renderApp('/home')
    await waitFor(() => expect(screen.queryByTestId('settings-seam')).toBeNull())
    expect(screen.queryByText('Base Mandate')).toBeNull()
    home.unmount()

    renderApp('/agent')
    await waitFor(() => expect(screen.queryByTestId('settings-seam')).toBeNull())
    expect(screen.queryByText('Base Mandate')).toBeNull()

    const strategy = renderApp('/strategy')
    await waitFor(() => expect(screen.queryByTestId('settings-seam')).toBeNull())
    expect(screen.queryByText('Base Mandate')).toBeNull()
    strategy.unmount()
  })
})

describe('App presentation clock route scope (Stitch 15)', () => {
  it('does not rerender the app shell every second on a non-money route', async () => {
    let renders = 0
    const view = render(
      <MemoryRouter
        initialEntries={['/settings']}
        future={{ v7_startTransition: true, v7_relativeSplatPath: true }}
      >
        <Profiler
          id="app-shell"
          onRender={() => {
            renders += 1
          }}
        >
          <App />
        </Profiler>
      </MemoryRouter>
    )
    await waitFor(() => expect(harness.settingsProps).not.toBeNull())
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50))
    })
    renders = 0
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1150))
    })
    expect(renders).toBe(0)
    view.unmount()
  })
})

describe('App hidden-tab polling split (Stitch 14 correction)', () => {
  function setDocumentVisibility(state) {
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => state,
    })
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => state === 'hidden',
    })
    document.dispatchEvent(new Event('visibilitychange'))
  }

  async function flushAsync(turns = 8) {
    for (let i = 0; i < turns; i += 1) {
      await act(async () => {
        await Promise.resolve()
      })
    }
  }

  it('keeps risk monitoring and lifeboat reads running every hidden cycle while money, grant and yield reads pause', async () => {
    vi.useFakeTimers()
    try {
      localStorage.setItem(
        `yv_positions_${ACCOUNT_A.toLowerCase()}`,
        JSON.stringify({
          [SOROBAN_ACTIVE_VAULT_ADDRESS]: { vaultName: 'Test Vault', balance: '10000000' },
        })
      )
      const view = renderApp('/home')
      await flushAsync()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      await flushAsync()

      // One visible 15s cycle lets restored positions reach the monitor before hiding.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000)
      })
      await flushAsync()
      expect(readLifeboatState).toHaveBeenCalled()
      expect(harness.fastReeval).toHaveBeenCalled()

      readLifeboatState.mockClear()
      harness.fastReeval.mockClear()
      discoverOwnerScopes.mockClear()
      grantHarness.loadActiveGrant.mockClear()
      readSupplyAprBps.mockClear()
      loadDeviceBasePositions.mockClear()
      // Let the AI cooldown expire before hiding so this still proves the hidden monitor
      // attempts exactly one new AI check once allowed, while the next hidden tick stays gated.
      recordCouncilAiAttempt(ACCOUNT_A, Date.now() - 16 * 60 * 1000)

      await act(async () => {
        setDocumentVisibility('hidden')
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000)
      })
      await flushAsync()

      expect(readLifeboatState).toHaveBeenCalledTimes(2)
      expect(harness.fastReeval).toHaveBeenCalledTimes(1)
      expect(discoverOwnerScopes).not.toHaveBeenCalled()
      expect(grantHarness.loadActiveGrant).not.toHaveBeenCalled()
      expect(readSupplyAprBps).not.toHaveBeenCalled()
      expect(loadDeviceBasePositions).not.toHaveBeenCalled()

      await act(async () => {
        setDocumentVisibility('visible')
      })
      await flushAsync()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      await flushAsync()

      expect(discoverOwnerScopes).toHaveBeenCalledTimes(1)
      expect(grantHarness.loadActiveGrant).toHaveBeenCalledTimes(1)
      expect(readSupplyAprBps).toHaveBeenCalledTimes(1)
      view.unmount()
    } finally {
      setDocumentVisibility('visible')
      vi.useRealTimers()
    }
  })
})

describe('App council monitor AI cooldown (Stitch final)', () => {
  async function flushAsync(turns = 8) {
    for (let i = 0; i < turns; i += 1) {
      await act(async () => {
        await Promise.resolve()
      })
    }
  }

  async function settleMount() {
    await flushAsync()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    await flushAsync()
  }

  function seedPositions(account = ACCOUNT_A) {
    localStorage.setItem(
      `yv_positions_${account.toLowerCase()}`,
      JSON.stringify({
        [SOROBAN_ACTIVE_VAULT_ADDRESS]: { vaultName: 'Test Vault', balance: '10000000' },
      })
    )
  }

  it('makes exactly one AI call while the AI keeps failing for 10 minutes', async () => {
    vi.useFakeTimers()
    try {
      seedPositions()
      harness.fastReeval.mockResolvedValue({
        passed: false,
        error: 'AI unavailable',
        confidence: 0,
      })
      const view = renderApp('/home')
      await settleMount()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000)
      })
      await flushAsync()
      expect(harness.fastReeval).toHaveBeenCalledTimes(1)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
      })
      await flushAsync()
      expect(harness.fastReeval).toHaveBeenCalledTimes(1)
      view.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('allows exactly one new AI attempt after 15 minutes and keeps the cooldown across remount', async () => {
    vi.useFakeTimers()
    try {
      seedPositions()
      harness.fastReeval.mockResolvedValue({ passed: false, error: 'AI unavailable' })
      let view = renderApp('/home')
      await settleMount()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000)
      })
      await flushAsync()
      expect(harness.fastReeval).toHaveBeenCalledTimes(1)

      view.unmount()
      await flushAsync()
      harness.fastReeval.mockClear()

      view = renderApp('/home')
      await settleMount()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000)
      })
      await flushAsync()
      expect(harness.fastReeval).not.toHaveBeenCalled()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(15 * 60 * 1000)
      })
      await flushAsync()
      expect(harness.fastReeval).toHaveBeenCalledTimes(1)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000)
      })
      await flushAsync()
      expect(harness.fastReeval).toHaveBeenCalledTimes(1)
      view.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the cooldown per account', async () => {
    vi.useFakeTimers()
    try {
      seedPositions(ACCOUNT_A)
      seedPositions(ACCOUNT_B)
      harness.fastReeval.mockResolvedValue({ passed: false, error: 'AI unavailable' })
      const view = renderApp('/home')
      await settleMount()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000)
      })
      await flushAsync()
      expect(harness.fastReeval).toHaveBeenCalledTimes(1)

      await act(async () => {
        harness.accountListener({ ...harness.account, address: ACCOUNT_B, epoch: 10 })
      })
      await flushAsync()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000)
      })
      await flushAsync()
      expect(harness.fastReeval).toHaveBeenCalledTimes(2)

      await act(async () => {
        harness.accountListener({ ...harness.account, address: ACCOUNT_A, epoch: 11 })
      })
      await flushAsync()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000)
      })
      await flushAsync()
      expect(harness.fastReeval).toHaveBeenCalledTimes(2)
      view.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps reading Lifeboat state every 15s while a council AI call hangs', async () => {
    vi.useFakeTimers()
    try {
      seedPositions()
      const pending = deferred()
      harness.fastReeval.mockReturnValue(pending.promise)
      const view = renderApp('/home')
      await settleMount()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000)
      })
      await flushAsync()
      expect(harness.fastReeval).toHaveBeenCalledTimes(1)

      readLifeboatState.mockClear()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(45_000)
      })
      await flushAsync()
      expect(readLifeboatState).toHaveBeenCalledTimes(3)
      expect(harness.fastReeval).toHaveBeenCalledTimes(1)

      view.unmount()
      pending.resolve({ passed: false, error: 'late' })
      await flushAsync()
    } finally {
      vi.useRealTimers()
    }
  })

  it('discards an in-flight AI result after the account switches', async () => {
    vi.useFakeTimers()
    try {
      seedPositions()
      const pending = deferred()
      harness.fastReeval.mockReturnValue(pending.promise)
      const view = renderApp('/home')
      await settleMount()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000)
      })
      await flushAsync()
      expect(harness.fastReeval).toHaveBeenCalledTimes(1)

      await act(async () => {
        harness.accountListener({ ...harness.account, address: ACCOUNT_B, epoch: 10 })
      })
      await flushAsync()
      harness.saveSnapshot.mockClear()

      await act(async () => {
        pending.resolve({ passed: true, confidence: 0.9 })
        await pending.promise
      })
      await flushAsync()
      expect(harness.saveSnapshot).not.toHaveBeenCalled()
      view.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('discards an in-flight AI result after unmount', async () => {
    vi.useFakeTimers()
    try {
      seedPositions()
      const pending = deferred()
      harness.fastReeval.mockReturnValue(pending.promise)
      const view = renderApp('/home')
      await settleMount()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000)
      })
      await flushAsync()
      expect(harness.fastReeval).toHaveBeenCalledTimes(1)

      view.unmount()
      harness.saveSnapshot.mockClear()
      pending.resolve({ passed: true, confidence: 0.9 })
      await flushAsync()
      expect(harness.saveSnapshot).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('App Settings active grant permission controls', () => {
  async function waitForConnectedWallet() {
    await waitFor(() =>
      expect(
        document.querySelector('summary.header-wallet-trigger:not(.is-disconnected)')
      ).toBeTruthy()
    )
  }

  async function openSettingsFromAccount() {
    await waitForConnectedWallet()
    const summary = document.querySelector('summary.header-wallet-trigger')
    fireEvent.click(summary)
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    await waitFor(() => expect(screen.getByTestId('settings-seam')).toBeTruthy())
    expect(screen.queryByRole('dialog', { name: 'Settings' })).toBeNull()
  }

  // Settings only asks for the revoke. The transaction belongs to the explicit answer in the
  // hoisted confirmation, so every flow below goes through the same dialog the owner sees.
  async function askToRevoke() {
    await act(async () => {
      harness.settingsProps.onRevokeGrant()
    })
    const dialog = await screen.findByRole('dialog', { name: 'Stop funding all agents?' })
    expect(grantHarness.revokeGrant).not.toHaveBeenCalled()
    return dialog
  }

  async function confirmRevoke({ clicks = 1 } = {}) {
    const dialog = await askToRevoke()
    const confirm = within(dialog).getByRole('button', { name: 'Revoke grant' })
    await act(async () => {
      for (let click = 0; click < clicks; click += 1) fireEvent.click(confirm)
      await Promise.resolve()
    })
  }

  it('loads the active grant into Settings and reloads it as still active after a page reload', async () => {
    grantHarness.loadActiveGrant.mockResolvedValue(GRANT_A)
    const first = renderApp('/settings')

    await waitFor(() => expect(harness.settingsProps?.grant).toEqual(GRANT_A))
    expect(harness.settingsProps).toMatchObject({
      userAddress: ACCOUNT_A,
      grant: GRANT_A,
      revokePending: false,
      revokeError: null,
    })
    expect(typeof harness.settingsProps.onRevokeGrant).toBe('function')
    expect(harness.settingsProps).not.toHaveProperty('permActive')
    expect(harness.settingsProps).not.toHaveProperty('permExpiresAt')
    expect(harness.settingsProps).not.toHaveProperty('permissionCount')
    expect(harness.settingsProps).not.toHaveProperty('onRevoke')
    expect(grantHarness.loadActiveGrant).toHaveBeenCalledWith({ owner: ACCOUNT_A })

    first.unmount()
    harness.settingsProps = null
    grantHarness.loadActiveGrant.mockClear()
    const second = renderApp('/settings')

    await waitFor(() => expect(harness.settingsProps?.grant).toEqual(GRANT_A))
    expect(grantHarness.loadActiveGrant).toHaveBeenCalledWith({ owner: ACCOUNT_A })
    second.unmount()
  })

  it.each([
    [
      'Keep grant',
      (dialog) => fireEvent.click(within(dialog).getByRole('button', { name: 'Keep grant' })),
    ],
    ['Escape', (dialog) => fireEvent.keyDown(dialog, { key: 'Escape' })],
  ])('%s closes the revoke confirmation without sending a transaction', async (_label, dismiss) => {
    grantHarness.loadActiveGrant.mockResolvedValue(GRANT_A)
    renderApp('/settings')
    await waitFor(() => expect(harness.settingsProps?.grant).toEqual(GRANT_A))

    const dialog = await askToRevoke()
    await act(async () => dismiss(dialog))

    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Stop funding all agents?' })).toBeNull()
    )
    expect(grantHarness.revokeGrant).not.toHaveBeenCalled()
    expect(harness.settingsProps.grant).toEqual(GRANT_A)
    expect(harness.settingsProps.revokePending).toBe(false)
  })

  it('drops an open revoke confirmation when the active wallet changes', async () => {
    grantHarness.loadActiveGrant.mockImplementation(async ({ owner }) =>
      owner === ACCOUNT_A ? GRANT_A : GRANT_B
    )
    renderApp('/settings')
    await waitFor(() => expect(harness.settingsProps?.grant).toEqual(GRANT_A))
    await askToRevoke()

    await act(async () => {
      harness.accountListener({ ...harness.account, address: ACCOUNT_B, epoch: 10 })
    })

    await waitFor(() => expect(harness.settingsProps?.grant).toEqual(GRANT_B))
    expect(screen.queryByRole('dialog', { name: 'Stop funding all agents?' })).toBeNull()
    expect(grantHarness.revokeGrant).not.toHaveBeenCalled()
  })

  it('calls revokeGrant once with the active owner and account, then clears resume and rereads permission', async () => {
    grantHarness.loadActiveGrant
      .mockResolvedValueOnce(GRANT_A)
      .mockResolvedValueOnce({ state: 'none' })
    const pending = deferred()
    grantHarness.revokeGrant.mockReturnValue(pending.promise)
    const resumeKey = `yv_resume_${ACCOUNT_A.toLowerCase()}`
    localStorage.setItem(resumeKey, JSON.stringify(RESUME_SNAPSHOT))
    renderApp('/settings')

    await waitFor(() => expect(harness.settingsProps?.grant).toEqual(GRANT_A))
    await confirmRevoke()

    expect(grantHarness.revokeGrant).toHaveBeenCalledTimes(1)
    expect(grantHarness.revokeGrant).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: ACCOUNT_A,
        activeAccount: harness.account,
        getCurrentActiveAccount: expect.any(Function),
      })
    )
    await waitFor(() => expect(harness.settingsProps?.revokePending).toBe(true))
    expect(grantHarness.clearResume).not.toHaveBeenCalled()
    expect(grantHarness.loadActiveGrant).toHaveBeenCalledTimes(1)

    await act(async () => {
      pending.resolve({ hash: 'HREVOKE', status: 'SUCCESS' })
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    await waitFor(() => expect(harness.settingsProps?.revokePending).toBe(false))
    await waitFor(() => expect(harness.settingsProps?.grant).toEqual({ state: 'none' }))
    expect(grantHarness.clearResume).toHaveBeenCalledWith(ACCOUNT_A)
    expect(localStorage.getItem(resumeKey)).toBeNull()
    expect(grantHarness.loadActiveGrant).toHaveBeenCalledTimes(2)
  })

  it('clears the resumed session banner only after a successful Revoke grant', async () => {
    grantHarness.loadActiveGrant.mockResolvedValue(GRANT_A)
    grantHarness.revokeGrant.mockResolvedValue({ hash: 'HREVOKE', status: 'SUCCESS' })
    const resumeKey = `yv_resume_${ACCOUNT_A.toLowerCase()}`
    localStorage.setItem(resumeKey, JSON.stringify(RESUME_SNAPSHOT))
    renderApp('/home')

    await waitFor(() => expect(screen.getByText(/Session resumed/)).toBeTruthy())
    await openSettingsFromAccount()
    await waitFor(() => expect(harness.settingsProps?.grant).toEqual(GRANT_A))

    await confirmRevoke()

    await waitFor(() => expect(screen.queryByText(/Session resumed/)).toBeNull())
    expect(localStorage.getItem(resumeKey)).toBeNull()
  })

  it('two rapid Revoke grant clicks send only one transaction', async () => {
    grantHarness.loadActiveGrant.mockResolvedValue(GRANT_A)
    const pending = deferred()
    grantHarness.revokeGrant.mockReturnValue(pending.promise)
    renderApp('/settings')

    await waitFor(() => expect(harness.settingsProps?.grant).toEqual(GRANT_A))
    await confirmRevoke({ clicks: 2 })

    expect(grantHarness.revokeGrant).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(harness.settingsProps?.revokePending).toBe(true))

    await act(async () => {
      pending.resolve({ hash: 'HREVOKE', status: 'SUCCESS' })
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(grantHarness.revokeGrant).toHaveBeenCalledTimes(1)
  })

  it.each([
    [
      'wallet rejection',
      () =>
        Promise.reject(
          Object.assign(new Error('User rejected the request.'), { code: 'ACTION_REJECTED' })
        ),
      'You rejected the transaction in your wallet.',
    ],
    [
      'transaction failure',
      () =>
        Promise.reject(
          Object.assign(new Error('Transaction failed on network.'), {
            shortMessage: 'Transaction failed on network.',
          })
        ),
      'Transaction failed on network.',
    ],
    [
      'non-success status',
      () => Promise.resolve({ hash: 'HFAILED', status: 'FAILED' }),
      'Revocation was not confirmed. Please try again.',
    ],
  ])(
    '%s keeps the active grant visible, surfaces moneyGrantError, and does not clear the session',
    async (_label, revokeImpl, expectedError) => {
      grantHarness.loadActiveGrant.mockResolvedValue(GRANT_A)
      grantHarness.revokeGrant.mockImplementation(revokeImpl)
      renderApp('/settings')

      await waitFor(() => expect(harness.settingsProps?.grant).toEqual(GRANT_A))
      const readsBefore = grantHarness.loadActiveGrant.mock.calls.length
      await confirmRevoke()

      await waitFor(() => expect(harness.settingsProps?.revokeError).toBe(expectedError))
      expect(harness.settingsProps.grant).toEqual(GRANT_A)
      expect(harness.settingsProps.revokePending).toBe(false)
      expect(grantHarness.clearResume).not.toHaveBeenCalled()
      expect(grantHarness.loadActiveGrant).toHaveBeenCalledTimes(readsBefore)
    }
  )

  it('ignores an old account revoke success after switching to a new account', async () => {
    grantHarness.loadActiveGrant.mockImplementation(async ({ owner }) =>
      owner === ACCOUNT_A ? GRANT_A : GRANT_B
    )
    const pending = deferred()
    grantHarness.revokeGrant.mockReturnValueOnce(pending.promise)
    renderApp('/settings')

    await waitFor(() => expect(harness.settingsProps?.grant).toEqual(GRANT_A))
    await confirmRevoke()
    await waitFor(() => expect(harness.settingsProps?.revokePending).toBe(true))

    await act(async () => {
      harness.accountListener({ ...harness.account, address: ACCOUNT_B, epoch: 10 })
    })
    await waitFor(() => expect(harness.settingsProps?.userAddress).toBe(ACCOUNT_B))
    await waitFor(() => expect(harness.settingsProps?.grant).toEqual(GRANT_B))

    await act(async () => {
      pending.resolve({ hash: 'HOLDA', status: 'SUCCESS' })
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(harness.settingsProps.userAddress).toBe(ACCOUNT_B)
    expect(harness.settingsProps.grant).toEqual(GRANT_B)
    expect(harness.settingsProps.revokeError).toBeNull()
    expect(harness.settingsProps.revokePending).toBe(false)
    expect(grantHarness.clearResume).not.toHaveBeenCalled()
  })

  it('does not surface an old account revoke failure on the new account after a switch', async () => {
    grantHarness.loadActiveGrant.mockImplementation(async ({ owner }) =>
      owner === ACCOUNT_A ? GRANT_A : GRANT_B
    )
    const pending = deferred()
    grantHarness.revokeGrant.mockReturnValueOnce(pending.promise)
    renderApp('/settings')

    await waitFor(() => expect(harness.settingsProps?.grant).toEqual(GRANT_A))
    await confirmRevoke()
    await waitFor(() => expect(harness.settingsProps?.revokePending).toBe(true))

    await act(async () => {
      harness.accountListener({ ...harness.account, address: ACCOUNT_B, epoch: 10 })
    })
    await waitFor(() => expect(harness.settingsProps?.userAddress).toBe(ACCOUNT_B))
    await waitFor(() => expect(harness.settingsProps?.grant).toEqual(GRANT_B))

    await act(async () => {
      pending.reject(
        Object.assign(new Error('User rejected the request.'), { code: 'ACTION_REJECTED' })
      )
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(harness.settingsProps.userAddress).toBe(ACCOUNT_B)
    expect(harness.settingsProps.grant).toEqual(GRANT_B)
    expect(harness.settingsProps.revokeError).toBeNull()
    expect(harness.settingsProps.revokePending).toBe(false)
  })

  it('opens Settings as a page from the account menu, with the same grant state as the direct link', async () => {
    grantHarness.loadActiveGrant.mockResolvedValue(GRANT_A)
    const page = renderApp('/settings')

    await waitFor(() => expect(harness.settingsProps?.grant).toEqual(GRANT_A))
    const pageProps = harness.settingsProps
    const pageSeam = screen.getByTestId('settings-seam')
    expect(pageSeam.getAttribute('data-grant-state')).toBe('known')
    expect(pageSeam.getAttribute('data-grant-remaining')).toBe('5000000000')
    page.unmount()
    harness.settingsProps = null

    renderApp('/home')
    await openSettingsFromAccount()
    await waitFor(() => expect(harness.settingsProps?.grant).toEqual(GRANT_A))
    const menuSeam = screen.getByTestId('settings-seam')
    expect(menuSeam.getAttribute('data-grant-state')).toBe(
      pageSeam.getAttribute('data-grant-state')
    )
    expect(menuSeam.getAttribute('data-grant-remaining')).toBe(
      pageSeam.getAttribute('data-grant-remaining')
    )
    expect(menuSeam.getAttribute('data-revoke-pending')).toBe(
      pageSeam.getAttribute('data-revoke-pending')
    )
    expect(menuSeam.getAttribute('data-revoke-error')).toBe(
      pageSeam.getAttribute('data-revoke-error')
    )
    expect(harness.settingsProps.grant).toEqual(pageProps.grant)
    expect(harness.settingsProps.revokePending).toBe(pageProps.revokePending)
    expect(harness.settingsProps.revokeError).toBe(pageProps.revokeError)
    expect(typeof harness.settingsProps.onRevokeGrant).toBe('function')
  })

  it('disconnect clears wallet-backed grant state without revoking or logging a permission revocation', async () => {
    grantHarness.loadActiveGrant.mockResolvedValue(GRANT_A)
    renderApp('/settings')

    await waitFor(() => expect(harness.settingsProps?.grant).toEqual(GRANT_A))
    await act(async () => {
      harness.settingsProps.onDisconnect()
    })
    await waitFor(() => expect(harness.settingsProps?.userAddress).toBeNull())
    expect(harness.settingsProps.grant).toBeNull()
    expect(harness.settingsProps.revokePending).toBe(false)
    expect(harness.settingsProps.revokeError).toBeNull()

    const source = await readFile(
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../app.jsx'),
      'utf8'
    )
    const revokeStart = source.indexOf('async function handleRevokeGrant()')
    const revokeEnd = source.indexOf('function handleConfirmBaseWithdraw', revokeStart)
    expect(revokeStart).toBeGreaterThan(-1)
    expect(revokeEnd).toBeGreaterThan(revokeStart)
    const revokeBlock = source.slice(revokeStart, revokeEnd)
    const statusGuard = revokeBlock.indexOf("result?.status !== 'SUCCESS'")
    const logCall = revokeBlock.indexOf('addLog(')
    expect(statusGuard).toBeGreaterThan(-1)
    expect(logCall).toBeGreaterThan(statusGuard)
    const catchBlock = revokeBlock.slice(revokeBlock.indexOf('} catch (err) {'))
    expect(catchBlock).not.toMatch(/addLog\(/)
    const logSnippet = revokeBlock.slice(logCall, revokeBlock.indexOf('})', logCall))
    expect(logSnippet).not.toMatch(/halt/i)

    const disconnectStart = source.indexOf('const handleDisconnect = () => {')
    const disconnectEnd = source.indexOf('const handleResetAgentSettings', disconnectStart)
    const disconnectBlock = source.slice(disconnectStart, disconnectEnd)
    expect(disconnectStart).toBeGreaterThan(-1)
    expect(disconnectBlock).not.toMatch(/PermissionRevoked/)
    expect(disconnectBlock).toMatch(/WalletDisconnected/)
    expect(disconnectBlock).not.toMatch(/revok/i)
  })
})
