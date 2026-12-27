// Scan-before-send: StrKey classification + known-vault check + F8 eligibility verdict.
// HONESTY: app-layer verdict only — not on-chain-verifiable.
import { StrKey } from '@stellar/stellar-sdk'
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
import { runtimeValue } from '../_guard.js'
import { storeFrom } from './_db.js'
import { requireVfKey } from './_vfauth.js'

const bigintSafe = (_, v) => (typeof v === 'bigint' ? v.toString() : v)

export default async function handler(req, res, deps = {}) {
  const ctx = await requireVfKey(req, res, storeFrom(req), { scope: 'scan' })
  if (!ctx) return
  const target = String(req.body?.target || '')
  const protocol = req.body?.protocol || 'blend-usdc'
  const kind = StrKey.isValidEd25519PublicKey(target)
    ? 'account'
    : StrKey.isValidContract(target)
      ? 'contract'
      : 'invalid'
  const isKnownVault =
    kind === 'contract' && target === runtimeValue(req, 'SOROBAN_VAULT_ADDRESS', '')
  const out = { kind, isKnownVault }
  if (isKnownVault) {
    const network = deps.network ?? STELLAR_NETWORK
    const nowMs = deps.nowMs ?? Date.now()
    if (isBaseVault({ protocol, factSlug: protocol, address: target })) {
      out.eligibility = {
        protocol,
        eligible: false,
        code: 'BASE_UNSUPPORTED',
        message: BASE_REJECTED_REASON,
        reasons: [BASE_REJECTED_REASON],
        isFixture: false,
      }
    } else if (isTestnetNetwork(network) && protocol === TESTNET_POOL_PROTOCOL) {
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
      out.eligibility = testnetPoolVerdict(evaluateTestnetPool(readResult), protocol)
    } else {
      try {
        const resolved = resolveVaultFacts(protocol)
        out.eligibility = evaluate({ ...resolved, vault: target, amount: 10000000n }, nowMs)
      } catch (err) {
        out.eligibility = {
          protocol,
          eligible: false,
          reasons: [`facts unavailable: ${err.message}`],
          isFixture: false,
        }
      }
    }
  }
  res.statusCode = 200
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify(out, bigintSafe))
}
