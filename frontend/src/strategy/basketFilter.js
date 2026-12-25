// Enforcement A core (pure). Drops ineligible protocols, re-normalizes survivor allocations to
// sum 1, and reports all-fail so the caller can hard-stop before dispatch.
import { resolve } from './vaultFacts.js'
import { evaluate } from './eligibilityGate.js'
import { venueDisclosure } from './venueTruth.js'
import {
  evaluateTestnetPool,
  isTestnetNetwork,
  testnetPoolVerdict,
  TESTNET_POOL_PROTOCOL,
} from './testnetPoolGate.js'

// Base catalog entries set factSlug because `protocol` alone collides with the Stellar
// mainnet-analog entries (e.g. both carry 'aave-v3'); factSlug disambiguates the fact lookup.
// Exported: app.jsx must key every verdictBySlug/SNAPSHOT lookup through this SAME function —
// indexing by bare a.vault.protocol elsewhere would re-collide/miss for base vaults.
export const slugFor = (a) => a.vault.factSlug || a.vault.protocol

export const BASE_REJECTED_REASON = 'Base pools are not enabled for deposits.'

export function isBaseVault(vault) {
  if (!vault || typeof vault !== 'object') return false
  if (vault.venueKind === 'base-custody-proxy' || vault.chain === 'base') return true
  if (typeof vault.factSlug === 'string' && vault.factSlug.endsWith('-base')) return true
  const address = vault.address || vault.addr
  return typeof address === 'string' && /^0x[a-fA-F0-9]{40}$/.test(address)
}

/**
 * Evaluate one destination under the active network's rule:
 * - Base pools are always rejected.
 * - Stellar testnet uses the live testnet pool gate (requires a read result).
 * - Mainnet / unknown networks keep the original eligibilityGate.js evaluation unchanged.
 */
export function evaluateDestination({
  slug,
  vault,
  network,
  nowMs = Date.now(),
  testnetPoolRead,
} = {}) {
  if (isBaseVault(vault)) {
    return {
      protocol: slug,
      eligible: false,
      code: 'BASE_UNSUPPORTED',
      message: BASE_REJECTED_REASON,
      reasons: [BASE_REJECTED_REASON],
      isFixture: false,
    }
  }
  if (isTestnetNetwork(network)) {
    if (slug !== TESTNET_POOL_PROTOCOL) {
      throw new Error(`no eligibility facts for protocol: ${slug}`)
    }
    return testnetPoolVerdict(evaluateTestnetPool(testnetPoolRead), slug)
  }
  return evaluate(resolve(slug), nowMs)
}

export function evaluateAgentEligibility(agent, options = {}) {
  return evaluateDestination({
    slug: slugFor(agent),
    vault: agent?.vault,
    ...options,
  })
}

export function filterBasket(agents, verdictBySlug) {
  const survivorsRaw = []
  const dropped = []
  for (const a of agents) {
    const verdict = verdictBySlug[slugFor(a)]
    if (verdict && verdict.eligible) survivorsRaw.push(a)
    else
      dropped.push({
        agent: a,
        verdict: verdict || { eligible: false, reasons: ['No eligibility decision is available.'] },
      })
  }
  const total = survivorsRaw.reduce((acc, a) => acc + a.allocation, 0)
  const survivors = survivorsRaw.map((a) => ({
    ...a,
    allocationFraction: total > 0 ? a.allocation / total : 0,
  }))
  return { survivors, dropped, allFailed: survivors.length === 0 }
}

/**
 * Resolve facts + evaluate each agent's protocol (throw => reject), then filter. The Enforcement A entry.
 * `options` is optional: `{ network, testnetPoolRead }` routes testnet Stellar venues through the
 * live testnet pool gate while mainnet/unknown networks stay on eligibilityGate.js.
 */
export function computeBasket(agents, nowMs = Date.now(), options = {}) {
  const { network, testnetPoolRead } = options || {}
  const verdictBySlug = {}
  for (const a of agents) {
    const slug = slugFor(a)
    // `disclosure` is sourced from venueTruth.js (the agent's own `vault` record), NEVER from the
    // eligibility snapshot's `meta.label` — a Base proxy's fact slug is keyed to reputational facts
    // borrowed from its mainnet analog (e.g. 'aave-v3-base' <- 'aave-v3'), and that label must not
    // leak out as if the proxy were a live Aave/Morpho/Moonwell position.
    // Reading it happens INSIDE the try: a contradictory record (AI-hallucinated `chain` vs a
    // validated address) makes venueDisclosure throw, and that must sink only THIS agent's
    // verdict fail-closed — never crash computeBasket for every other agent in the same call.
    try {
      const disclosure = venueDisclosure(a.vault)
      verdictBySlug[slug] = {
        ...evaluateAgentEligibility(a, { network, nowMs, testnetPoolRead }),
        disclosure,
      }
    } catch (err) {
      verdictBySlug[slug] = {
        protocol: slug,
        eligible: false,
        reasons: [`Eligibility data is unavailable: ${err.message}`],
        isFixture: false,
        disclosure: null,
      }
    }
  }
  const { survivors, dropped, allFailed } = filterBasket(agents, verdictBySlug)
  return { verdictBySlug, survivors, dropped, allFailed }
}
