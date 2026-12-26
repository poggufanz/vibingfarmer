// Stage 5B: real partialWithdraw outcomes -> deposit-ledger contents for every terminal state.
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { partialWithdraw } from '../../stellar/partialWithdraw.js'
import {
  applyPartialWithdrawal,
  applyPartialWithdrawalOutcome,
  loadDepositLedger,
  recordDepositLedger,
} from '../positionsStore.js'

const PPS_SCALE = 10_000_000n
const SECRET = 'SANNPHPONDNLIZ7DWOSNPUSVWJF7ILLMVQWGURVNYXHI6J6QFGXLNSQM'
const AGENT = 'CAGENT'
const OWNER = 'GOWNER'

const ownerBoundary = (owner = OWNER, epoch = 1) => {
  const activeAccount = Object.freeze({
    version: 1,
    kind: owner.startsWith('C') ? 'C' : 'G',
    address: owner,
    networkPassphrase: 'Test SDF Network ; September 2015',
    connectorId: owner.startsWith('C') ? 'vf-wallet' : 'freighter',
    epoch,
  })
  return { activeAccount, getCurrentActiveAccount: () => activeAccount }
}

function baseDeps() {
  const submitted = []
  return {
    submitted,
    getRelayerAddress: async () => 'GRELAYER',
    readVaultShares: async () => 100_000_000n,
    readPricePerShare: async () => PPS_SCALE,
    readTokenBalance: async () => 20_000_000n,
    loadExitKey: () => ({ publicKey: 'GPUB', secret: SECRET }),
    buildAgentAuthedInvoke: async ({ method }) => ({ xdr: `XDR:${method}` }),
    submitViaRelay: async ({ xdr }) => (
      submitted.push(xdr),
      { hash: `H:${xdr}`, status: 'SUCCESS' }
    ),
    waitForTx: async () => ({ status: 'SUCCESS' }),
  }
}

async function withdraw(deps = baseDeps(), overrides = {}) {
  return partialWithdraw({
    owner: OWNER,
    agentAddress: AGENT,
    amountUnits: 20_000_000n,
    ...ownerBoundary(),
    deps,
    ...overrides,
  })
}

function seedLedger(owner = OWNER, agent = AGENT) {
  recordDepositLedger(owner, {
    agent,
    shares: '1000000000',
    assetsIn: '1000000000',
    ppsAtDeposit: String(PPS_SCALE),
    txHash: 'HDEPOSIT',
  })
}

function applyOutcome(error, result, { owner = OWNER, agent = AGENT } = {}) {
  return applyPartialWithdrawalOutcome(owner, { agent, error, result })
}

describe('partialWithdraw outcome -> deposit ledger', () => {
  let store
  let prevLocalStorage
  beforeEach(() => {
    store = new Map()
    prevLocalStorage = globalThis.localStorage
    globalThis.localStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => void store.set(k, String(v)),
      removeItem: (k) => void store.delete(k),
    }
    seedLedger()
  })
  afterEach(() => {
    globalThis.localStorage = prevLocalStorage
  })

  test('confirmed success reduces principal proportionally', async () => {
    const result = await withdraw()
    const ledger = applyOutcome(null, result)
    expect(ledger[0]).toEqual(expect.objectContaining({ agent: AGENT, assetsIn: '800000000' }))
    expect(ledger[0].principalUnavailable).toBeUndefined()
    expect(loadDepositLedger(OWNER)[0].assetsIn).toBe('800000000')
  })

  test('redeem SUCCESS then balance read failure carries evidence and reduces principal', async () => {
    const deps = baseDeps()
    deps.readTokenBalance = async () => {
      throw new Error('rpc balance read failed')
    }
    const error = await withdraw(deps).catch((e) => e)
    expect(error.sharesBefore).toBe(100_000_000n)
    expect(error.redeemedShares).toBe(20_000_000n)
    const ledger = applyOutcome(error, null)
    expect(ledger[0]).toEqual(expect.objectContaining({ agent: AGENT, assetsIn: '800000000' }))
    expect(ledger[0].principalUnavailable).toBeUndefined()
  })

  test.each([
    ['zero', 0n],
    ['null', null],
  ])(
    'redeem SUCCESS then %s balance carries evidence and reduces principal',
    async (_label, balance) => {
      const deps = baseDeps()
      deps.readTokenBalance = async () => balance
      const error = await withdraw(deps).catch((e) => e)
      expect(error.sharesBefore).toBe(100_000_000n)
      expect(error.redeemedShares).toBe(20_000_000n)
      const ledger = applyOutcome(error, null)
      expect(ledger[0]).toEqual(expect.objectContaining({ agent: AGENT, assetsIn: '800000000' }))
    }
  )

  test('redeem SUCCESS then transfer VF_SUBMISSION_UNKNOWN keeps code, adds evidence, reduces principal', async () => {
    const deps = baseDeps()
    deps.submitViaRelay = async ({ xdr }) => {
      deps.submitted.push(xdr)
      if (xdr === 'XDR:redeem') return { hash: 'HREDEEM', status: 'SUCCESS' }
      throw Object.assign(new Error('lost contact after transfer submission'), {
        code: 'VF_SUBMISSION_UNKNOWN',
        submission: 'unknown',
      })
    }
    const error = await withdraw(deps).catch((e) => e)
    expect(error.code).toBe('VF_SUBMISSION_UNKNOWN')
    expect(error.submission).toBe('unknown')
    expect(error.sharesBefore).toBe(100_000_000n)
    expect(error.redeemedShares).toBe(20_000_000n)
    const ledger = applyOutcome(error, null)
    expect(ledger[0]).toEqual(expect.objectContaining({ agent: AGENT, assetsIn: '800000000' }))
    expect(ledger[0].principalUnavailable).toBeUndefined()
  })

  test('unknown redeem outcome marks the agent principalUnavailable', async () => {
    const deps = baseDeps()
    deps.submitViaRelay = async () => {
      throw Object.assign(new Error('lost contact after redeem submission'), {
        code: 'VF_SUBMISSION_UNKNOWN',
        submission: 'unknown',
      })
    }
    const error = await withdraw(deps).catch((e) => e)
    expect(error.code).toBe('VF_SUBMISSION_UNKNOWN')
    expect(error.submission).toBe('unknown')
    const ledger = applyOutcome(error, null)
    expect(ledger[0].principalUnavailable).toBe(true)
    expect(loadDepositLedger(OWNER)[0].principalUnavailable).toBe(true)
  })

  test('redeem PENDING after duplicate submission marks principalUnavailable', async () => {
    const deps = baseDeps()
    deps.submitViaRelay = vi.fn(
      async ({ xdr }) => (deps.submitted.push(xdr), { hash: 'H:PENDING', status: 'duplicate' })
    )
    deps.waitForTx = vi.fn(async () => ({ status: 'PENDING' }))
    const error = await withdraw(deps).catch((e) => e)
    expect(error.code).toBe('VF_SUBMISSION_UNKNOWN')
    expect(error.submission).toBe('unknown')
    const ledger = applyOutcome(error, null)
    expect(ledger[0].principalUnavailable).toBe(true)
  })

  test('redeem accepted (duplicate) then defaultWaitForTx RPC failure is unknown and marks only that agent unavailable', async () => {
    recordDepositLedger(OWNER, {
      agent: 'CAGENT2',
      shares: '500000000',
      assetsIn: '500000000',
      ppsAtDeposit: String(PPS_SCALE),
      txHash: 'HDEPOSIT2',
    })
    const deps = baseDeps()
    deps.submitViaRelay = vi.fn(
      async ({ xdr }) => (deps.submitted.push(xdr), { hash: 'HREDEEM', status: 'duplicate' })
    )
    delete deps.waitForTx
    const error = await withdraw(deps, {
      server: {
        getTransaction: async () => {
          throw new Error('rpc getTransaction unavailable')
        },
      },
    }).catch((e) => e)
    expect(error.code).toBe('VF_SUBMISSION_UNKNOWN')
    expect(error.submission).toBe('unknown')
    const ledger = applyOutcome(error, null)
    expect(ledger.find((e) => e.agent === AGENT).principalUnavailable).toBe(true)
    expect(ledger.find((e) => e.agent === 'CAGENT2').principalUnavailable).toBeUndefined()
    expect(
      loadDepositLedger(OWNER).find((e) => e.agent === 'CAGENT2').principalUnavailable
    ).toBeUndefined()
  })

  test('redeem accepted (duplicate) then waitForTx RPC rejection is unknown and marks only that agent unavailable', async () => {
    recordDepositLedger(OWNER, {
      agent: 'CAGENT2',
      shares: '500000000',
      assetsIn: '500000000',
      ppsAtDeposit: String(PPS_SCALE),
      txHash: 'HDEPOSIT2',
    })
    const deps = baseDeps()
    deps.submitViaRelay = vi.fn(
      async ({ xdr }) => (deps.submitted.push(xdr), { hash: 'HREDEEM', status: 'duplicate' })
    )
    deps.waitForTx = vi.fn(async () => {
      throw new Error('rpc poll rejected')
    })
    const error = await withdraw(deps).catch((e) => e)
    expect(error.code).toBe('VF_SUBMISSION_UNKNOWN')
    expect(error.submission).toBe('unknown')
    const ledger = applyOutcome(error, null)
    expect(ledger.find((e) => e.agent === AGENT).principalUnavailable).toBe(true)
    expect(ledger.find((e) => e.agent === 'CAGENT2').principalUnavailable).toBeUndefined()
  })

  test('redeem polling preserves an error that already carries a code', async () => {
    const deps = baseDeps()
    deps.submitViaRelay = vi.fn(
      async ({ xdr }) => (deps.submitted.push(xdr), { hash: 'HREDEEM', status: 'duplicate' })
    )
    const coded = Object.assign(new Error('coded polling failure'), {
      code: 'ACTIVE_ACCOUNT_CHANGED',
    })
    deps.waitForTx = vi.fn(async () => {
      throw coded
    })
    const error = await withdraw(deps).catch((e) => e)
    expect(error).toBe(coded)
    expect(error.code).toBe('ACTIVE_ACCOUNT_CHANGED')
  })

  test('transfer accepted then waitForTx RPC rejection keeps VF_SUBMISSION_UNKNOWN and redeem evidence and reduces once', async () => {
    const deps = baseDeps()
    deps.submitViaRelay = async ({ xdr }) => {
      deps.submitted.push(xdr)
      if (xdr === 'XDR:redeem') return { hash: 'HREDEEM', status: 'SUCCESS' }
      return { hash: 'HTRANSFER', status: 'duplicate' }
    }
    deps.waitForTx = vi.fn(async () => {
      throw new Error('rpc poll rejected')
    })
    const error = await withdraw(deps).catch((e) => e)
    expect(error.code).toBe('VF_SUBMISSION_UNKNOWN')
    expect(error.submission).toBe('unknown')
    expect(error.sharesBefore).toBe(100_000_000n)
    expect(error.redeemedShares).toBe(20_000_000n)
    expect(error.redeemHash).toBe('HREDEEM')
    const ledger = applyOutcome(error, null)
    expect(ledger[0]).toEqual(expect.objectContaining({ agent: AGENT, assetsIn: '800000000' }))
    expect(ledger[0].principalUnavailable).toBeUndefined()
    const replay = applyOutcome(error, null)
    expect(replay[0].assetsIn).toBe('800000000')
  })

  test('transfer accepted then defaultWaitForTx RPC rejection keeps VF_SUBMISSION_UNKNOWN and evidence', async () => {
    const deps = baseDeps()
    deps.submitViaRelay = async ({ xdr }) => {
      deps.submitted.push(xdr)
      if (xdr === 'XDR:redeem') return { hash: 'HREDEEM', status: 'SUCCESS' }
      return { hash: 'HTRANSFER', status: 'duplicate' }
    }
    delete deps.waitForTx
    const error = await withdraw(deps, {
      server: {
        getTransaction: async () => {
          throw new Error('rpc getTransaction unavailable')
        },
      },
    }).catch((e) => e)
    expect(error.code).toBe('VF_SUBMISSION_UNKNOWN')
    expect(error.submission).toBe('unknown')
    expect(error.sharesBefore).toBe(100_000_000n)
    expect(error.redeemedShares).toBe(20_000_000n)
    expect(error.redeemHash).toBe('HREDEEM')
    const ledger = applyOutcome(error, null)
    expect(ledger[0].assetsIn).toBe('800000000')
  })

  const codedPollingErrors = [
    ['JSON-RPC -32603 numeric', -32603],
    ['JSON-RPC -32000 numeric', -32000],
    ['JSON-RPC 429 numeric', 429],
    ['network ECONNRESET string', 'ECONNRESET'],
    ['network ETIMEDOUT string', 'ETIMEDOUT'],
    ['network ENOTFOUND string', 'ENOTFOUND'],
    ['network EAI_AGAIN string', 'EAI_AGAIN'],
    ['network ERR_SOCKET_CLOSED string', 'ERR_SOCKET_CLOSED'],
  ]

  test.each(codedPollingErrors)(
    'redeem accepted (duplicate) + waitForTx %s is unknown and marks only that agent unavailable',
    async (_label, code) => {
      recordDepositLedger(OWNER, {
        agent: 'CAGENT2',
        shares: '500000000',
        assetsIn: '500000000',
        ppsAtDeposit: String(PPS_SCALE),
        txHash: 'HDEPOSIT2',
      })
      const deps = baseDeps()
      deps.submitViaRelay = vi.fn(
        async ({ xdr }) => (deps.submitted.push(xdr), { hash: 'HREDEEM', status: 'duplicate' })
      )
      const cause = Object.assign(new Error('sensitive rpc payload SECRET-CANARY'), { code })
      deps.waitForTx = vi.fn(async () => {
        throw cause
      })
      const error = await withdraw(deps).catch((e) => e)
      expect(error).toMatchObject({
        code: 'VF_SUBMISSION_UNKNOWN',
        submission: 'unknown',
        stage: 'redeem',
      })
      expect(error.cause).toBe(cause)
      expect(error.message).not.toContain('SECRET-CANARY')
      const ledger = applyOutcome(error, null)
      expect(ledger.find((e) => e.agent === AGENT).principalUnavailable).toBe(true)
      expect(ledger.find((e) => e.agent === 'CAGENT2').principalUnavailable).toBeUndefined()
    }
  )

  test.each(codedPollingErrors)(
    'redeem accepted (duplicate) + defaultWaitForTx getTransaction %s is unknown and marks only that agent unavailable',
    async (_label, code) => {
      const deps = baseDeps()
      deps.submitViaRelay = vi.fn(
        async ({ xdr }) => (deps.submitted.push(xdr), { hash: 'HREDEEM', status: 'duplicate' })
      )
      delete deps.waitForTx
      const cause = Object.assign(new Error('sensitive rpc payload SECRET-CANARY'), { code })
      const error = await withdraw(deps, {
        server: {
          getTransaction: async () => {
            throw cause
          },
        },
      }).catch((e) => e)
      expect(error).toMatchObject({
        code: 'VF_SUBMISSION_UNKNOWN',
        submission: 'unknown',
        stage: 'redeem',
      })
      expect(error.cause).toBe(cause)
      expect(error.message).not.toContain('SECRET-CANARY')
      const ledger = applyOutcome(error, null)
      expect(ledger.find((e) => e.agent === AGENT).principalUnavailable).toBe(true)
    }
  )

  test.each(codedPollingErrors)(
    'transfer accepted + waitForTx %s keeps VF_SUBMISSION_UNKNOWN and redeem evidence and reduces once',
    async (_label, code) => {
      const deps = baseDeps()
      deps.submitViaRelay = async ({ xdr }) => {
        deps.submitted.push(xdr)
        if (xdr === 'XDR:redeem') return { hash: 'HREDEEM', status: 'SUCCESS' }
        return { hash: 'HTRANSFER', status: 'duplicate' }
      }
      const cause = Object.assign(new Error('sensitive rpc payload SECRET-CANARY'), { code })
      deps.waitForTx = vi.fn(async () => {
        throw cause
      })
      const error = await withdraw(deps).catch((e) => e)
      expect(error).toMatchObject({
        code: 'VF_SUBMISSION_UNKNOWN',
        submission: 'unknown',
        stage: 'transfer',
      })
      expect(error.cause).toBe(cause)
      expect(error.message).not.toContain('SECRET-CANARY')
      expect(error.sharesBefore).toBe(100_000_000n)
      expect(error.redeemedShares).toBe(20_000_000n)
      expect(error.redeemHash).toBe('HREDEEM')
      const ledger = applyOutcome(error, null)
      expect(ledger[0]).toEqual(expect.objectContaining({ agent: AGENT, assetsIn: '800000000' }))
      expect(ledger[0].principalUnavailable).toBeUndefined()
      expect(applyOutcome(error, null)[0].assetsIn).toBe('800000000')
    }
  )

  test.each(codedPollingErrors)(
    'transfer accepted + defaultWaitForTx getTransaction %s keeps VF_SUBMISSION_UNKNOWN and redeem evidence and reduces once',
    async (_label, code) => {
      const deps = baseDeps()
      deps.submitViaRelay = async ({ xdr }) => {
        deps.submitted.push(xdr)
        if (xdr === 'XDR:redeem') return { hash: 'HREDEEM', status: 'SUCCESS' }
        return { hash: 'HTRANSFER', status: 'duplicate' }
      }
      delete deps.waitForTx
      const cause = Object.assign(new Error('sensitive rpc payload SECRET-CANARY'), { code })
      const error = await withdraw(deps, {
        server: {
          getTransaction: async () => {
            throw cause
          },
        },
      }).catch((e) => e)
      expect(error).toMatchObject({
        code: 'VF_SUBMISSION_UNKNOWN',
        submission: 'unknown',
        stage: 'transfer',
      })
      expect(error.cause).toBe(cause)
      expect(error.message).not.toContain('SECRET-CANARY')
      expect(error.sharesBefore).toBe(100_000_000n)
      expect(error.redeemedShares).toBe(20_000_000n)
      expect(error.redeemHash).toBe('HREDEEM')
      const ledger = applyOutcome(error, null)
      expect(ledger[0].assetsIn).toBe('800000000')
      expect(applyOutcome(error, null)[0].assetsIn).toBe('800000000')
    }
  )

  test('polling preserves an original VF_SUBMISSION_UNKNOWN error identity', async () => {
    const deps = baseDeps()
    deps.submitViaRelay = vi.fn(
      async ({ xdr }) => (deps.submitted.push(xdr), { hash: 'HREDEEM', status: 'duplicate' })
    )
    const original = Object.assign(new Error('original unknown submission'), {
      code: 'VF_SUBMISSION_UNKNOWN',
      submission: 'unknown',
    })
    deps.waitForTx = vi.fn(async () => {
      throw original
    })
    const error = await withdraw(deps).catch((e) => e)
    expect(error).toBe(original)
    expect(error.code).toBe('VF_SUBMISSION_UNKNOWN')
  })

  test('polling preserves a definitive domain-coded error that carries submission evidence', async () => {
    const deps = baseDeps()
    deps.submitViaRelay = vi.fn(
      async ({ xdr }) => (deps.submitted.push(xdr), { hash: 'HREDEEM', status: 'duplicate' })
    )
    const definitive = Object.assign(new Error('relay refused before submission'), {
      code: 'VF_RELAY_REFUSED',
      submission: 'not-submitted',
    })
    deps.waitForTx = vi.fn(async () => {
      throw definitive
    })
    const error = await withdraw(deps).catch((e) => e)
    expect(error).toBe(definitive)
    expect(error.code).toBe('VF_RELAY_REFUSED')
    expect(error.submission).toBe('not-submitted')
  })

  test('transfer submit RPC-coded failure after redeem SUCCESS is unknown with evidence', async () => {
    const deps = baseDeps()
    deps.submitViaRelay = async ({ xdr }) => {
      deps.submitted.push(xdr)
      if (xdr === 'XDR:redeem') return { hash: 'HREDEEM', status: 'SUCCESS' }
      throw Object.assign(new Error('sensitive transfer rpc SECRET-CANARY'), { code: -32603 })
    }
    const error = await withdraw(deps).catch((e) => e)
    expect(error).toMatchObject({
      code: 'VF_SUBMISSION_UNKNOWN',
      submission: 'unknown',
      stage: 'transfer',
    })
    expect(error.cause?.code).toBe(-32603)
    expect(error.message).not.toContain('SECRET-CANARY')
    expect(error.sharesBefore).toBe(100_000_000n)
    expect(error.redeemedShares).toBe(20_000_000n)
    expect(error.redeemHash).toBe('HREDEEM')
    expect(applyOutcome(error, null)[0].assetsIn).toBe('800000000')
  })

  test('definite redeem failure leaves principal untouched', async () => {
    const deps = baseDeps()
    deps.submitViaRelay = vi.fn(
      async ({ xdr }) => (deps.submitted.push(xdr), { hash: 'H:FAILED', status: 'FAILED' })
    )
    deps.waitForTx = vi.fn(async () => ({ status: 'FAILED' }))
    const error = await withdraw(deps).catch((e) => e)
    expect(error.code).toBeUndefined()
    expect(error.sharesBefore).toBeUndefined()
    const ledger = applyOutcome(error, null)
    expect(ledger).toEqual([expect.objectContaining({ agent: AGENT, assetsIn: '1000000000' })])
    expect(ledger[0].principalUnavailable).toBeUndefined()
  })

  test('redeem not submitted (relay refusal) leaves principal untouched', async () => {
    const deps = baseDeps()
    deps.submitViaRelay = async () => {
      throw new Error('The Stellar relay refused this transaction')
    }
    const error = await withdraw(deps).catch((e) => e)
    expect(error.code).toBeUndefined()
    expect(error.sharesBefore).toBeUndefined()
    const ledger = applyOutcome(error, null)
    expect(ledger[0]).toEqual(expect.objectContaining({ agent: AGENT, assetsIn: '1000000000' }))
    expect(ledger[0].principalUnavailable).toBeUndefined()
  })

  test('ACTIVE_ACCOUNT_CHANGED never writes the ledger, even with share evidence', async () => {
    const error = Object.assign(new Error('active account changed'), {
      code: 'ACTIVE_ACCOUNT_CHANGED',
      sharesBefore: 100_000_000n,
      redeemedShares: 20_000_000n,
      redeemHash: 'HREDEEM',
    })
    const ledger = applyOutcome(error, null)
    expect(ledger).toEqual([expect.objectContaining({ agent: AGENT, assetsIn: '1000000000' })])
    expect(loadDepositLedger(OWNER)[0].assetsIn).toBe('1000000000')
    expect(loadDepositLedger('GOTHER')).toEqual([])
  })

  test('repeating the same withdrawal never reduces principal twice', async () => {
    const deps = baseDeps()
    const result = await withdraw(deps)
    const first = applyOutcome(null, result)
    expect(first[0].assetsIn).toBe('800000000')
    const retried = applyOutcome(null, result)
    expect(retried[0].assetsIn).toBe('800000000')
    expect(loadDepositLedger(OWNER)[0].assetsIn).toBe('800000000')

    // Same evidence repeated without a withdrawal id is also idempotent.
    const again = applyPartialWithdrawal(OWNER, {
      agent: AGENT,
      sharesBefore: 100_000_000n,
      sharesRedeemed: 20_000_000n,
    })
    expect(again[0].assetsIn).toBe('800000000')
  })

  test('a later distinct withdrawal still reduces principal once', async () => {
    const result = await withdraw()
    applyOutcome(null, result)
    const second = applyPartialWithdrawal(OWNER, {
      agent: AGENT,
      sharesBefore: 80_000_000n,
      sharesRedeemed: 20_000_000n,
      withdrawalId: 'HREDEEM-2',
    })
    expect(second[0].assetsIn).toBe('600000000')
  })

  test('two different redeem hashes with identical share evidence both reduce principal proportionally', async () => {
    const deps1 = baseDeps()
    deps1.submitViaRelay = async ({ xdr }) => {
      deps1.submitted.push(xdr)
      return {
        hash: xdr === 'XDR:redeem' ? 'HREDEEM1' : 'HTRANSFER1',
        status: 'SUCCESS',
      }
    }
    const first = await withdraw(deps1)
    expect(applyOutcome(null, first)[0].assetsIn).toBe('800000000')

    // Same pre-withdraw shares and redeemed shares, but a distinct redeem hash is a distinct
    // withdrawal: apply the same 80% proportion again (800m * 80/100 = 640m).
    const deps2 = baseDeps()
    deps2.submitViaRelay = async ({ xdr }) => {
      deps2.submitted.push(xdr)
      return {
        hash: xdr === 'XDR:redeem' ? 'HREDEEM2' : 'HTRANSFER2',
        status: 'SUCCESS',
      }
    }
    const second = await withdraw(deps2)
    expect(second.sharesBefore).toBe(100_000_000n)
    expect(second.redeemedShares).toBe(20_000_000n)
    expect(second.redeemHash).toBe('HREDEEM2')
    const ledger = applyOutcome(null, second)
    expect(ledger[0].assetsIn).toBe('640000000')
    expect(loadDepositLedger(OWNER)[0].assetsIn).toBe('640000000')
  })

  test('two different redeem hashes with different share evidence each reduce principal proportionally', async () => {
    const deps1 = baseDeps()
    deps1.submitViaRelay = async ({ xdr }) => {
      deps1.submitted.push(xdr)
      return {
        hash: xdr === 'XDR:redeem' ? 'HREDEEM1' : 'HTRANSFER1',
        status: 'SUCCESS',
      }
    }
    const first = await withdraw(deps1)
    expect(applyOutcome(null, first)[0].assetsIn).toBe('800000000')

    const deps2 = baseDeps()
    deps2.readVaultShares = async () => 80_000_000n
    deps2.submitViaRelay = async ({ xdr }) => {
      deps2.submitted.push(xdr)
      return {
        hash: xdr === 'XDR:redeem' ? 'HREDEEM2' : 'HTRANSFER2',
        status: 'SUCCESS',
      }
    }
    const second = await withdraw(deps2)
    expect(second.sharesBefore).toBe(80_000_000n)
    expect(second.redeemedShares).toBe(20_000_000n)
    const ledger = applyOutcome(null, second)
    // 800m * (80m - 20m) / 80m = 600m.
    expect(ledger[0].assetsIn).toBe('600000000')
  })

  test('fallback without hashes stays idempotent on replay and proportional on distinct evidence', () => {
    const first = applyPartialWithdrawal(OWNER, {
      agent: AGENT,
      sharesBefore: 100_000_000n,
      sharesRedeemed: 20_000_000n,
    })
    expect(first[0].assetsIn).toBe('800000000')

    const replay = applyPartialWithdrawal(OWNER, {
      agent: AGENT,
      sharesBefore: 100_000_000n,
      sharesRedeemed: 20_000_000n,
    })
    expect(replay[0].assetsIn).toBe('800000000')

    const next = applyPartialWithdrawal(OWNER, {
      agent: AGENT,
      sharesBefore: 80_000_000n,
      sharesRedeemed: 20_000_000n,
    })
    expect(next[0].assetsIn).toBe('600000000')
  })

  test('fallback applies when either record lacks a hash', async () => {
    const result = await withdraw()
    applyOutcome(null, result)
    // Record has HREDEEM, replay has no hash: one side lacks a hash, so share/signature matches.
    const replayWithoutHash = applyPartialWithdrawal(OWNER, {
      agent: AGENT,
      sharesBefore: 100_000_000n,
      sharesRedeemed: 20_000_000n,
    })
    expect(replayWithoutHash[0].assetsIn).toBe('800000000')

    // A record without a hash followed by identical evidence carrying a hash still dedupes via
    // the share/signature fallback because the earlier side lacks a hash.
    const freshOwner = 'GNOHASH'
    recordDepositLedger(freshOwner, {
      agent: AGENT,
      shares: '1000000000',
      assetsIn: '1000000000',
      ppsAtDeposit: String(PPS_SCALE),
      txHash: 'HDEPOSIT',
    })
    applyPartialWithdrawal(freshOwner, {
      agent: AGENT,
      sharesBefore: 100_000_000n,
      sharesRedeemed: 20_000_000n,
    })
    const replayWithHash = applyPartialWithdrawal(freshOwner, {
      agent: AGENT,
      sharesBefore: 100_000_000n,
      sharesRedeemed: 20_000_000n,
      withdrawalId: 'H-LATER',
    })
    expect(replayWithHash[0].assetsIn).toBe('800000000')
  })
})
