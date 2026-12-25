import { evaluate } from '../../src/strategy/eligibilityGate.js'
import { resolve as resolveVaultFacts } from '../../src/strategy/vaultFacts.js'
import { STELLAR_NETWORK } from '../../src/stellar/config.js'
import { readContract as defaultReadContract } from '../../src/stellar/client.js'
import { isBaseVault, BASE_REJECTED_REASON } from '../../src/strategy/basketFilter.js'
import {
  evaluateTestnetPool,
  isTestnetNetwork,
  readTestnetPoolState,
  testnetPoolVerdict,
  TESTNET_POOL_PROTOCOL,
} from '../../src/strategy/testnetPoolGate.js'
import { storeFrom } from './_db.js'
import { requireVfKey } from './_vfauth.js'

const bigintSafe = (_, v) => (typeof v === 'bigint' ? v.toString() : v)
const json = (res, status, obj) => {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify(obj, bigintSafe))
}

export default async function handler(req, res, deps = {}) {
  const ctx = await requireVfKey(req, res, storeFrom(req), {
    scope: 'market',
    endpoint: 'eligibility',
  })
  if (!ctx) return
  const { vault, amount, protocol } = req.body ?? {}
  let amt
  try {
    amt = BigInt(amount)
  } catch {
    return json(res, 400, { error: 'Invalid amount' })
  }
  if (typeof vault !== 'string' || !vault) return json(res, 400, { error: 'Missing vault' })
  const slug = typeof protocol === 'string' && protocol ? protocol : vault
  const network = deps.network ?? STELLAR_NETWORK
  const nowMs = deps.nowMs ?? Date.now()

  if (isBaseVault({ protocol: slug, factSlug: slug, address: vault })) {
    return json(res, 200, {
      allow: false,
      verdict: {
        protocol: slug,
        eligible: false,
        code: 'BASE_UNSUPPORTED',
        message: BASE_REJECTED_REASON,
        reasons: [BASE_REJECTED_REASON],
        isFixture: false,
      },
      reasons: [BASE_REJECTED_REASON],
    })
  }

  if (isTestnetNetwork(network)) {
    if (slug !== TESTNET_POOL_PROTOCOL) {
      return json(res, 200, {
        allow: false,
        verdict: null,
        reasons: [`facts unavailable: no eligibility facts for protocol: ${slug}`],
      })
    }
    const readTest = deps.readTestnetPoolState ?? readTestnetPoolState
    let readResult
    try {
      readResult = await readTest({
        readContract: deps.readContract ?? defaultReadContract,
        nowMs,
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        ...(deps.horizonUrl ? { horizonUrl: deps.horizonUrl } : {}),
      })
    } catch {
      readResult = { ok: false, missing: ['readTestnetPoolState'], readAt: nowMs }
    }
    const verdict = testnetPoolVerdict(evaluateTestnetPool(readResult), slug)
    return json(res, 200, {
      allow: verdict.eligible,
      verdict,
      reasons: verdict.reasons,
      code: verdict.code,
      message: verdict.message,
      readAt: verdict.readAt,
    })
  }

  // Fail-closed: resolve by explicit protocol, else treat vault as the slug. No silent default —
  // an unknown protocol must reject, never inherit another protocol's facts.
  let resolved
  try {
    resolved = resolveVaultFacts(slug)
  } catch (err) {
    return json(res, 200, {
      allow: false,
      verdict: null,
      reasons: [`facts unavailable: ${err.message}`],
    })
  }
  const verdict = evaluate({ ...resolved, vault, amount: amt }, nowMs)
  json(res, 200, {
    allow: verdict.eligible ?? false,
    verdict,
    reasons: verdict.reasons ?? [],
  })
}
