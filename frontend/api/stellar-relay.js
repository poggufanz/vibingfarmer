// Server-side Soroban gasless relay. Wraps an agent- or owner-authorized inner Soroban
// transaction in a fee-bump paid by the server's relayer keypair, submits via Soroban RPC, polls
// to a result.
//
// Security model (dumb fee sponsor): the relay does NOT authorize the action — the inner tx
// already carries whatever on-chain auth entry the caller needed (the agent custom account's
// __check_auth ed25519 entry for a deposit/pull/exit, or a passkey C owner's Soroban auth entry
// for a grant/revoke/exit/registration — see frontend/src/stellar/ownerAuthorization.js). The
// relay only pays the XLM fee. Abuse is bounded entirely by `assertRelayableTransaction` (Task 5)
// — a fail-closed, versioned allowlist of the EXACT operation shapes the client can produce:
// funding_router grant/pull, exit_router sweep, pinned-agent revoke/owner_withdraw/
// set_exit_signer, the SEP-41 revoke-approve, vault deposit/redeem, pinned-agent token transfer
// (F11 exit-leg-2 / partial-withdraw leg 2), CCTP deposit_for_burn, and the pinned smart-account
// deploy. Every other shape is rejected — deny by default. Router address(es) and agent wasm
// hash(es) are CSV env LISTS (SOROBAN_ROUTER_ADDRESSES / SOROBAN_AGENT_WASM_HASHES, each falling
// back to the single-value env) so v1 and v2/v3 contracts relay side by side during migration.
// The relayer SECRET is server-held (STELLAR_RELAYER_SECRET) — never in the client bundle.
//
// Actions:
//   { action: 'wallet' }            → { address }           (relayer pubkey — fund it)
//   { action: 'submit', xdr }       → { hash, status }      (fee-bump + submit + poll)

import {
  runnerKeyValid,
  runnerNetworkValid,
  verifyRunnerSubmission,
} from './stellar-runner-auth.js'
import { applyCors, runtimeEnv, runtimeValue } from './_guard.js'
import { durableRateLimit, RATE_LIMIT_UPSERT_SQL } from './durableRateLimit.js'
import { StrKey } from '@stellar/stellar-sdk'
import {
  agentCapabilityFor,
  STELLAR_RELAY_FACTS as TRACKED_STELLAR_RELAY_FACTS,
} from './agentCapabilities.js'
import {
  accountAuthorizationFromEntry,
  assertOwnerWithdrawAuthorization,
  assertTransactionSourceAuthorization,
  OwnerWithdrawAuthorizationError,
} from './stellar-relay-auth.js'

const RELAYER_SECRET = (req) => runtimeValue(req, 'STELLAR_RELAYER_SECRET', '')
const AGENT_ALLOWLIST = (req) => runtimeValue(req, 'SOROBAN_AGENT_ALLOWLIST', '')
const TOKEN_MESSENGER = (req) => runtimeValue(req, 'SOROBAN_TOKEN_MESSENGER_ADDRESS', '')

// Fee-bump base fee = inner fee + this margin (stroops). 0.1 XLM is generous on testnet and
// safely clears the SDK's "fee-bump fee >= inner fee" floor for our single-op deposit txs.
const FEE_MARGIN = 1_000_000n

export class RelayError extends Error {}

/** The sponsor quota failed closed before signing/submitting (503 already sent by handler). */
export class RelaySponsorLimitError extends RelayError {}

/** The RPC submission may have landed, but no terminal chain result was proved. */
export class RelaySubmissionUnknownError extends RelayError {
  constructor(message, { result = null, httpStatus = 502, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'RelaySubmissionUnknownError'
    this.code = 'VF_SUBMISSION_UNKNOWN'
    this.submission = 'unknown'
    this.result = result
    this.httpStatus = httpStatus
  }
}

const RELAY_RESULT_STATUSES = new Set(['SUCCESS', 'FAILED', 'PENDING', 'NOT_FOUND', 'ERROR'])
const isCanonicalRelayHash = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const isBytes32 = (value) => value instanceof Uint8Array && value.byteLength === 32
const isU32 = (value) =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffffffff
const isU64 = (value) => typeof value === 'bigint' && value >= 0n && value <= 0xffffffffffffffffn
const isI128 = (value) => typeof value === 'bigint'
const isPlainObject = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function isValidHarnessLadderStep(step) {
  return (
    isPlainObject(step) &&
    Object.keys(step).length === 3 &&
    isU32(step.cap_bps) &&
    step.cap_bps > 0 &&
    step.cap_bps <= 10_000 &&
    isU32(step.min_runs) &&
    isU64(step.min_age_s)
  )
}

function isValidHarnessStruct(harness) {
  if (!isPlainObject(harness) || Object.keys(harness).length !== 8) return false
  if (
    !isBytes32(harness.playbook) ||
    typeof harness.guard !== 'string' ||
    typeof harness.guardian !== 'string' ||
    !isI128(harness.max_tranche) ||
    !isI128(harness.min_tranche) ||
    !isU64(harness.min_interval_s) ||
    !isU32(harness.max_util_bps) ||
    harness.max_util_bps > 10_000 ||
    !Array.isArray(harness.ladder) ||
    harness.ladder.length < 1 ||
    harness.ladder.length > 4
  ) {
    return false
  }
  return harness.ladder.every(isValidHarnessLadderStep)
}

function bytesEqual(a, b) {
  if (a.byteLength !== b.byteLength) return false
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function isValidHarnessAgentInit(init) {
  if (!isPlainObject(init) || Object.keys(init).length !== 11) return false
  if (!Object.prototype.hasOwnProperty.call(init, 'exit_signer')) return false
  if (!isBytes32(init.signer)) return false
  if (init.exit_signer !== null && init.exit_signer !== undefined) {
    if (!isBytes32(init.exit_signer)) return false
    if (bytesEqual(init.exit_signer, init.signer)) return false
  }
  return (
    isBytes32(init.salt) &&
    isI128(init.cap) &&
    typeof init.token === 'string' &&
    typeof init.target === 'string' &&
    isU32(init.kind) &&
    isBytes32(init.mint_recipient) &&
    isU32(init.destination_domain) &&
    isU64(init.period_duration) &&
    isU64(init.expiry)
  )
}

function safeRelayResult(result) {
  if (!result || typeof result !== 'object') return {}
  const out = {}
  if (isCanonicalRelayHash(result.hash)) out.hash = result.hash
  if (typeof result.status === 'string' && RELAY_RESULT_STATUSES.has(result.status)) {
    out.status = result.status
  }
  if (typeof result.relayer === 'string' && /^G[A-Z2-7]{55}$/.test(result.relayer)) {
    out.relayer = result.relayer
  }
  if (typeof result.duplicate === 'boolean') out.duplicate = result.duplicate
  return out
}

/** A proved pre-submit refusal (bad shape, guard, failed simulation) is a safe 4xx, not unknown. */
export function relayRefusalHttpResponse() {
  return {
    status: 400,
    body: {
      code: 'VF_RELAY_REFUSED',
      error: 'Stellar relay refused the transaction',
    },
  }
}

/** Serialize typed ambiguity with only producer-known, allowlisted evidence. */
export function relayUnknownHttpResponse(error) {
  const result = safeRelayResult(error?.result)
  return {
    status: error?.httpStatus === 409 ? 409 : 502,
    body: {
      ...result,
      code: 'VF_SUBMISSION_UNKNOWN',
      error: 'Stellar relay submission outcome is unknown',
      submission: 'unknown',
    },
  }
}

/** Only a hash-backed SUCCESS/FAILED result is an ordinary terminal relay response. */
export function relayResultHttpResponse(result) {
  const terminal =
    isCanonicalRelayHash(result?.hash) &&
    (result.status === 'SUCCESS' || result.status === 'FAILED')
  if (terminal) return { status: 200, body: safeRelayResult(result) }
  return relayUnknownHttpResponse(
    new RelaySubmissionUnknownError('Stellar relay returned no hash-backed terminal result', {
      result: result && typeof result === 'object' ? result : null,
    })
  )
}

export const STELLAR_RELAY_FACTS = TRACKED_STELLAR_RELAY_FACTS

function has(env, key) {
  return Object.prototype.hasOwnProperty.call(env, key)
}

function validateContract(value, key) {
  if (!StrKey.isValidContract(String(value || ''))) throw new RelayError(`${key} is invalid`)
  return value
}

function validateHash(value, key) {
  if (!/^[a-f0-9]{64}$/.test(String(value || ''))) throw new RelayError(`${key} is invalid`)
  return value
}

function validateRpc(value, key) {
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    throw new RelayError(`${key} is invalid`)
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new RelayError(`${key} is invalid`)
  }
  if (parsed.search || parsed.hash) throw new RelayError(`${key} is invalid`)
  return parsed.toString().replace(/\/$/, '')
}

function scalarFact(env, key, canonical, { production, validate = (value) => value } = {}) {
  if (!has(env, key)) return canonical
  const value = validate(env[key], key)
  if (production && value !== canonical) {
    throw new RelayError(`${key} disagrees with tracked deployment facts`)
  }
  return value
}

function listFact(env, keys, canonical, { production, validate }) {
  const key = keys.find((candidate) => has(env, candidate))
  if (!key) return canonical
  const values = parseAllowlist(env[key])
  if (values.length === 0) throw new RelayError(`${key} is invalid`)
  values.forEach((value) => validate(value, key))
  if (new Set(values).size !== values.length) throw new RelayError(`${key} contains duplicates`)
  if (production && values.join(',') !== canonical.join(',')) {
    throw new RelayError(`${key} disagrees with tracked deployment facts`)
  }
  return Object.freeze(values)
}

export function loadStellarRelayConfig(env = process.env) {
  const production = env.NODE_ENV === 'production' || env.NODE_ENV === 'staging'
  const network = scalarFact(env, 'STELLAR_NETWORK', STELLAR_RELAY_FACTS.network, {
    production,
    validate: (value, key) => {
      if (!['testnet', 'public', 'futurenet', 'standalone'].includes(value)) {
        throw new RelayError(`${key} is invalid`)
      }
      return value
    },
  })
  const passphrase = scalarFact(env, 'STELLAR_NETWORK_PASSPHRASE', STELLAR_RELAY_FACTS.passphrase, {
    production,
    validate: (value, key) => {
      const containsControl =
        typeof value === 'string' && [...value].some((char) => char.charCodeAt(0) < 32)
      if (typeof value !== 'string' || !value.trim() || containsControl) {
        throw new RelayError(`${key} is invalid`)
      }
      return value
    },
  })
  const rpcUrl = scalarFact(env, 'SOROBAN_RPC_URL', STELLAR_RELAY_FACTS.rpcUrl, {
    production,
    validate: validateRpc,
  })
  const vaultAddress = scalarFact(env, 'SOROBAN_VAULT_ADDRESS', STELLAR_RELAY_FACTS.vaultAddress, {
    production,
    validate: validateContract,
  })
  const tokenAddress = scalarFact(env, 'SOROBAN_TOKEN_ADDRESS', STELLAR_RELAY_FACTS.tokenAddress, {
    production,
    validate: validateContract,
  })
  const routerAddresses = listFact(
    env,
    ['SOROBAN_ROUTER_ADDRESSES', 'SOROBAN_ROUTER_ADDRESS'],
    STELLAR_RELAY_FACTS.routerAddresses,
    { production, validate: validateContract }
  )
  const exitRouterAddress = scalarFact(
    env,
    'SOROBAN_EXIT_ROUTER_ADDRESS',
    STELLAR_RELAY_FACTS.exitRouterAddress,
    { production, validate: validateContract }
  )
  const accountWasmHash = scalarFact(
    env,
    'SOROBAN_ACCOUNT_WASM_HASH',
    STELLAR_RELAY_FACTS.accountWasmHash,
    { production, validate: validateHash }
  )
  const agentWasmHashes = listFact(
    env,
    ['SOROBAN_AGENT_WASM_HASHES', 'SOROBAN_AGENT_WASM_HASH'],
    STELLAR_RELAY_FACTS.agentWasmHashes,
    { production, validate: validateHash }
  )
  return Object.freeze({
    network,
    passphrase,
    rpcUrl,
    relayerPublic: STELLAR_RELAY_FACTS.relayerPublic,
    vaultAddress,
    tokenAddress,
    routerAddresses,
    exitRouterAddress,
    accountWasmHash,
    agentWasmHashes,
  })
}

// ─── warm-process replay guard, keyed by inner-tx hash (hex) ───
// PER-ISOLATE scope: each serverless isolate keeps its own Map (≤ SEEN_MAX entries, 30-min
// TTL, pruned on overflow). Within one isolate a legit client retry NEVER re-broadcasts:
// a 'done' entry returns the cached outcome with `duplicate: true`, and an 'in-flight'
// entry throws RelaySubmissionUnknownError (HTTP 409) instead of submitting again — so a
// timeout/refresh double-click sponsors the fee at most once per isolate.
// A retry landing on a DIFFERENT isolate is not short-circuited here. That residual
// double-sponsor is bounded, not eliminated: every isolate still passes the durable
// per-IP limit and the global sponsor backstop in the handler below, which converge on
// one D1 counter (≤ STELLAR_RELAY_GLOBAL_MAX sponsored submits/day across ALL isolates).
// No D1 idempotency write on the submit path by design: feeBumpAndSubmit stays a pure,
// side-effect-free function (heavily unit-tested), and a D1 write per submit would add
// hot-path latency to every sponsored transaction for a bound the daily backstop already
// enforces. Revisit only if per-day sponsor spend approaches the backstop.
const _seen = new Map() // innerHash → { state:'in-flight'|'done', out?, at }
const SEEN_MAX = 5000
const SEEN_TTL_MS = 30 * 60_000
export function _clearSeen() {
  _seen.clear()
}
function pruneSeen(now) {
  for (const [k, v] of _seen) if (now - v.at > SEEN_TTL_MS) _seen.delete(k)
}

// Comma-separated allowlist string → trimmed, non-empty entries (matches _guard.js's
// allowedOrigins parsing convention).
function parseAllowlist(raw) {
  return (raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

/**
 * Allowlist the inner tx the relay will sponsor. Replaces the single-branch `assertVaultDeposit`
 * (Task 4) with a fail-closed, versioned allowlist of every operation shape the client can
 * produce (frontend/src/stellar/ownerAuthorization.js's C-owner adapter + the pre-existing agent
 * session-key paths). DENY BY DEFAULT: any contract/function/argument combination not explicitly
 * matched below falls through to the final `throw` at the bottom.
 *
 * Allowed branches, in check order:
 *   1. vault `deposit` / `redeem`               — unchanged from Task 4 (any args; the vault and
 *      the calling agent's own on-chain scope bound abuse, not the relay).
 *   2. router `grant` / `pull` / `grant_v3` / `pull_v3` — schema-validated: grant's
 *      (owner:address, budgets:vec, expiry:u32, agents:vec), pull's (agent:address,
 *      amount:i128), grant_v3's (owner:address, token:address, mandate_ceiling:i128,
 *      per_run_max:i128, live_until_ledger:u32, agents:vec), and pull_v3's (permission_id:
 *      bytes32, execution_id:bytes32, agent:address, amount:i128) argument SHAPES must decode
 *      to the right native JS types. Business-rule depth (cap sizes, budget contents, ceilings,
 *      replay, scope drift) is the router contract's job, not the relay's.
 *   3. exit_router `sweep`                        — (owner:address, agents:vec<address>,
 *      to:address); `to` MUST equal `owner` (sweeps only reach the owner itself) and EVERY agent
 *      in the vec must run a pinned agent_account wasm (no allowlist fallback — "pinned" only).
 *   4. CCTP messenger `deposit_for_burn`           — unchanged from Task 4 (from must be a pinned
 *      agent_account wasm; no allowlist fallback).
 *   5. token `transfer` (from tokenAddr)           — unchanged agent from-check (allowlist OR
 *      wasm pin, F11 exit-leg-2 / partial-withdraw leg 2), PLUS two new checks: the amount must
 *      be positive, and `to` must be owner-shaped — a G account, or a C account running the
 *      pinned VF smart-account wasm. An agent can no longer be sponsored moving funds to an
 *      arbitrary contract.
 *   6. token `approve` (from tokenAddr)            — the SEP-41 revoke path only: amount MUST be
 *      exactly zero (never a positive/arbitrary approval), `spender` must be a listed router, and
 *      `from` must run the pinned VF smart-account wasm (a C owner's revoke is the only approve
 *      that ever reaches the relay — see ownerAuthorization.js's classicSubmission:'direct' for
 *      G, which never touches the relay for revoke).
 *   7. pinned agent `revoke` / `owner_withdraw` / `set_exit_signer` — wasm-pinned only (no
 *      allowlist fallback), with a light argument-shape check per function.
 *   8. smart-account `createContractV2` deploy      — unchanged from Task 4 (SAK createWallet).
 *
 * "Pinned" (agentWasmHashes) vs "allowlisted-or-pinned" (agentAllowlist ∪ agentWasmHashes) are
 * deliberately different gates: SOROBAN_AGENT_ALLOWLIST is documented (and was only ever wired)
 * for F11 exit-leg-2 token transfers — branches 3 and 7 do not widen its meaning to "any agent
 * action", they check the wasm pin only.
 * @param {object} inner decoded inner Transaction (TransactionBuilder.fromXDR output)
 * @param {{sdk:object, vaultAddr?:string, tokenAddr?:string, routerAddrs?:string[],
 *          exitRouterAddr?:string, agentAllowlist?:string, accountWasmHash?:string,
 *          agentWasmHashes?:string[], messengerAddr?:string,
 *          getWasmHash?:(contractId:string)=>Promise<string|null>}} opts `sdk` needs
 *          `{ Address, scValToNative }`. `getWasmHash` is required alongside `agentWasmHashes`/
 *          `accountWasmHash` to use any wasm-pin branch (null = every pin-gated branch closed).
 * @returns {Promise<void>} resolves when the tx is relayable; throws RelayError otherwise.
 */
export async function assertRelayableTransaction(
  inner,
  {
    sdk,
    vaultAddr = '',
    tokenAddr = '',
    routerAddrs = [],
    exitRouterAddr = '',
    agentAllowlist = '',
    accountWasmHash = '',
    agentWasmHashes = [],
    messengerAddr = '',
    getWasmHash = null,
    networkPassphrase = '',
    expectedNetworkPassphrase = '',
    expectedRelayer = '',
    currentLedger = 0,
    readAgentScope = null,
    readAccountAuthorization = null,
    sourceAuthorization = null,
  } = {}
) {
  const ops = inner.operations || []
  if (ops.length !== 1 || ops[0].type !== 'invokeHostFunction') {
    throw new RelayError('relay sponsors a single contract invocation only')
  }
  const hf = ops[0].func
  const kind = hf.switch().name

  if (kind === 'hostFunctionTypeCreateContractV2') {
    const exec = hf.createContractV2().executable()
    const isPinnedWasm =
      accountWasmHash &&
      exec.switch().name === 'contractExecutableWasm' &&
      exec.wasmHash().toString('hex') === accountWasmHash
    if (!isPinnedWasm) {
      throw new RelayError('relay sponsors smart-account deploys of the pinned wasm only')
    }
    return
  }
  if (kind !== 'hostFunctionTypeInvokeContract') {
    throw new RelayError('inner op is not a contract invocation')
  }
  const ic = hf.invokeContract()
  const contract = sdk.Address.fromScAddress(ic.contractAddress()).toString()
  const fnName = ic.functionName().toString()
  const native = ic.args().map((a) => sdk.scValToNative(a))

  // Wasm-pin-only agent check (SOROBAN_AGENT_WASM_HASHES), no allowlist fallback — used by the
  // sweep, messenger, and pinned-agent-action branches (see docstring on why the allowlist stays
  // scoped to token transfers only).
  const pinnedAgent = async (addrStr, relayOperation) => {
    if (!agentWasmHashes.length || !getWasmHash) return false
    let hash = null
    try {
      hash = await getWasmHash(addrStr)
    } catch {
      return false
    }
    if (!hash || !agentWasmHashes.includes(hash)) return null
    const capability = agentCapabilityFor(hash, relayOperation)
    return capability ? { hash, capability } : null
  }
  const isPinnedAgentWasm = async (addrStr, relayOperation) => {
    return Boolean(await pinnedAgent(addrStr, relayOperation))
  }
  // Allowlist OR wasm-pin — the F11 exit-leg-2 token-transfer gate, unchanged from Task 4.
  const agentAllowlistSet = new Set(parseAllowlist(agentAllowlist))
  const isAllowlistedOrPinnedAgent = async (addrStr) => {
    if (agentAllowlistSet.has(addrStr)) return true
    return isPinnedAgentWasm(addrStr, 'token_transfer')
  }
  // Owner-shaped recipient: a classic G account, or a C account running the pinned VF
  // smart-account wasm. No RPC needed for the (common) G case.
  const isOwnerShaped = async (addrStr) => {
    if (typeof addrStr !== 'string') return false
    if (StrKey.isValidEd25519PublicKey(addrStr)) return true
    if (!StrKey.isValidContract(addrStr)) return false
    if (!accountWasmHash || !getWasmHash) return false
    let hash = null
    try {
      hash = await getWasmHash(addrStr)
    } catch {
      return false
    }
    return hash === accountWasmHash
  }

  // 1. Vault deposit/redeem — unchanged (F11 exit leg 1 + the mainline agent deposit).
  if (vaultAddr && contract === vaultAddr) {
    if (fnName !== 'deposit' && fnName !== 'redeem') {
      throw new RelayError('inner tx is not a vault deposit/redeem')
    }
    return
  }

  // 2. funding_router grant/pull — schema-validated arguments.
  if (routerAddrs.length && routerAddrs.includes(contract)) {
    if (fnName === 'grant') {
      const ok =
        native.length === 4 &&
        typeof native[0] === 'string' &&
        Array.isArray(native[1]) &&
        typeof native[2] === 'number' &&
        Array.isArray(native[3])
      if (!ok) throw new RelayError('router.grant: argument schema mismatch')
      return
    }
    if (fnName === 'pull') {
      const ok =
        native.length === 2 && typeof native[0] === 'string' && typeof native[1] === 'bigint'
      if (!ok) throw new RelayError('router.pull: argument schema mismatch')
      return
    }
    // v3 (Task 4, bounded reusable grant) — schema-validated the same way; business-rule depth
    // (ceilings, replay, scope drift) is the router contract's job, not the relay's.
    // v3 (Task 4, bounded reusable grant) — schema-validated the same way; business-rule depth
    // (ceilings, replay, scope drift) is the router contract's job, not the relay's.
    if (fnName === 'grant_v3') {
      const ok =
        native.length === 6 &&
        typeof native[0] === 'string' && // owner
        typeof native[1] === 'string' && // token
        typeof native[2] === 'bigint' && // mandate_ceiling
        typeof native[3] === 'bigint' && // per_run_max
        typeof native[4] === 'number' && // live_until_ledger
        Array.isArray(native[5]) // agents
      if (!ok) throw new RelayError('router.grant_v3: argument schema mismatch')
      return
    }
    if (fnName === 'pull_v3') {
      const ok =
        native.length === 4 &&
        isBytes32(native[0]) && // permission_id
        isBytes32(native[1]) && // execution_id
        typeof native[2] === 'string' && // agent
        typeof native[3] === 'bigint' // amount
      if (!ok) throw new RelayError('router.pull_v3: argument schema mismatch')
      return
    }
    // Playbook Stage 3 harness functions — strict argument-shape validation; business-rule depth
    // (ladder monotonicity, cooldown, guard, authorization) stays inside funding_router.
    if (fnName === 'grant_h') {
      const ok =
        native.length === 6 &&
        typeof native[0] === 'string' && // owner
        typeof native[1] === 'string' && // token
        isI128(native[2]) && // mandate_ceiling
        isU32(native[3]) && // live_until_ledger
        isValidHarnessStruct(native[4]) && // harness
        Array.isArray(native[5]) && // agents
        native[5].length > 0 &&
        native[5].every(isValidHarnessAgentInit)
      if (!ok) throw new RelayError('router.grant_h: argument schema mismatch')
      return
    }
    if (fnName === 'enter') {
      const ok =
        native.length === 6 &&
        isBytes32(native[0]) && // permission_id
        isBytes32(native[1]) && // run_id
        isU32(native[2]) && // step
        isBytes32(native[3]) && // decision_digest
        typeof native[4] === 'string' && // agent
        isI128(native[5]) // amount
      if (!ok) throw new RelayError('router.enter: argument schema mismatch')
      return
    }
    if (fnName === 'set_playbook') {
      const ok = native.length === 2 && isBytes32(native[0]) && isValidHarnessStruct(native[1])
      if (!ok) throw new RelayError('router.set_playbook: argument schema mismatch')
      return
    }
    if (fnName === 'lower') {
      const ok =
        native.length === 3 &&
        isBytes32(native[0]) && // permission_id
        isU32(native[1]) && // max_level
        typeof native[2] === 'string' // caller
      if (!ok) throw new RelayError('router.lower: argument schema mismatch')
      return
    }
    if (fnName === 'pause') {
      const ok =
        native.length === 2 &&
        isBytes32(native[0]) && // permission_id
        typeof native[1] === 'string' // caller
      if (!ok) throw new RelayError('router.pause: argument schema mismatch')
      return
    }
    if (fnName === 'unpause') {
      const ok = native.length === 1 && isBytes32(native[0])
      if (!ok) throw new RelayError('router.unpause: argument schema mismatch')
      return
    }
    if (fnName === 'revoke_h') {
      const ok = native.length === 1 && isBytes32(native[0])
      if (!ok) throw new RelayError('router.revoke_h: argument schema mismatch')
      return
    }
    throw new RelayError('inner tx is not a relayable router function')
  }

  // 3. exit_router sweep — to MUST equal owner; every agent MUST be wasm-pinned.
  if (exitRouterAddr && contract === exitRouterAddr) {
    if (fnName !== 'sweep') throw new RelayError('exit router: only sweep is relayable')
    const ok =
      native.length === 3 &&
      typeof native[0] === 'string' &&
      Array.isArray(native[1]) &&
      native[1].length > 0 &&
      typeof native[2] === 'string'
    if (!ok) throw new RelayError('exit router sweep: argument schema mismatch')
    const [owner, agents, to] = native
    if (to !== owner) throw new RelayError('exit router sweep: to must equal owner')
    for (const agent of agents) {
      if (!(await isPinnedAgentWasm(agent, 'exit_router_sweep'))) {
        throw new RelayError('exit router sweep: every agent must run a pinned wasm')
      }
    }
    return
  }

  // 4. CCTP messenger deposit_for_burn — unchanged (wasm-pin only, no allowlist).
  if (messengerAddr && contract === messengerAddr) {
    if (fnName !== 'deposit_for_burn') {
      throw new RelayError('messenger: only deposit_for_burn is relayable')
    }
    if (!(await isPinnedAgentWasm(native[0], 'cctp_burn'))) {
      throw new RelayError('messenger: from is not a pinned agent')
    }
    return
  }

  // 5/6. Token contract: transfer (F11 exit-leg-2 / partial-withdraw leg 2) or the SEP-41
  // revoke-approve.
  if (tokenAddr && contract === tokenAddr) {
    if (fnName === 'transfer') {
      const ok =
        native.length === 3 &&
        typeof native[0] === 'string' &&
        typeof native[1] === 'string' &&
        typeof native[2] === 'bigint'
      if (!ok) throw new RelayError('token transfer: argument schema mismatch')
      const [from, to, amount] = native
      if (amount <= 0n) throw new RelayError('token transfer: amount must be positive')
      if (!(await isAllowlistedOrPinnedAgent(from))) {
        throw new RelayError('relay sponsors allowlisted agent-account transfers only')
      }
      if (!(await isOwnerShaped(to))) {
        throw new RelayError('token transfer: recipient must be the agent owner')
      }
      return
    }
    if (fnName === 'approve') {
      const ok =
        native.length === 4 &&
        typeof native[0] === 'string' &&
        typeof native[1] === 'string' &&
        typeof native[2] === 'bigint' &&
        typeof native[3] === 'number'
      if (!ok) throw new RelayError('token approve: argument schema mismatch')
      const [from, spender, amount] = native
      if (amount !== 0n) {
        throw new RelayError('relay sponsors a zero-amount (revoke) approval only')
      }
      if (!routerAddrs.includes(spender)) {
        throw new RelayError('token approve: spender must be an allowed router')
      }
      if (!accountWasmHash || !getWasmHash) {
        throw new RelayError('token approve: no smart-account wasm pin configured')
      }
      let hash = null
      try {
        hash = await getWasmHash(from)
      } catch {
        throw new RelayError('token approve: wasm lookup failed')
      }
      if (hash !== accountWasmHash) {
        throw new RelayError('token approve: from is not the pinned smart-account wasm')
      }
      return
    }
    throw new RelayError('inner tx is not an allowlisted token call')
  }

  // 7. Pinned agent_account: revoke / owner_withdraw / set_exit_signer.
  const agentIdentity = await pinnedAgent(contract)
  if (agentIdentity) {
    if (fnName === 'revoke') {
      if (native.length !== 0) throw new RelayError('agent revoke: unexpected arguments')
      if (!agentCapabilityFor(agentIdentity.hash, 'revoke')) {
        throw new RelayError('agent revoke: wasm capability is not proven')
      }
      return
    }
    if (fnName === 'owner_withdraw') {
      if (native.length !== 1 || typeof native[0] !== 'string') {
        throw new RelayError('agent owner_withdraw: argument schema mismatch')
      }
      try {
        await assertOwnerWithdrawAuthorization({
          transaction: inner,
          networkPassphrase,
          expectedNetworkPassphrase,
          expectedAgent: contract,
          expectedRelayer,
          expectedToken: tokenAddr,
          expectedVault: vaultAddr,
          wasmHash: agentIdentity.hash,
          currentLedger,
          readScope: readAgentScope,
          readAccountAuthorization,
          sourceAuthorization,
        })
      } catch (error) {
        if (error instanceof OwnerWithdrawAuthorizationError) {
          throw new RelayError(error.message)
        }
        throw error
      }
      return
    }
    if (fnName === 'set_exit_signer') {
      if (native.length !== 1 || !isBytes32(native[0])) {
        throw new RelayError('agent set_exit_signer: argument schema mismatch')
      }
      if (!agentCapabilityFor(agentIdentity.hash, 'set_exit_signer')) {
        throw new RelayError('agent set_exit_signer: wasm capability is not proven')
      }
      return
    }
    throw new RelayError('pinned agent: function not relayable')
  }

  throw new RelayError('inner tx does not target an allowlisted contract')
}

/** Poll getTransaction until it leaves NOT_FOUND, or the budget is spent. */
async function pollResult(rpcServer, hash, tries, intervalMs) {
  for (let i = 0; i < tries; i++) {
    const pollStartedAt = Date.now()
    const r = await rpcServer.getTransaction(hash)
    if (r.status && r.status !== 'NOT_FOUND') return r
    // Preserve the configured start-to-start interval without double-waiting after a slow RPC.
    const remaining = intervalMs - (Date.now() - pollStartedAt)
    if (i < tries - 1 && remaining > 0) await new Promise((res) => setTimeout(res, remaining))
  }
  return { status: 'PENDING' } // submitted but not yet observed — client may keep polling
}

/**
 * Fee-bump an already-authorized inner Soroban tx and submit it. Pays the fee from `secret`.
 * @param {object} p
 * @param {string} p.xdr            base64 inner-tx envelope (already auth-signed)
 * @param {string} p.secret         relayer S... secret
 * @param {string} p.passphrase     network passphrase
 * @param {string} p.vaultAddr      allowlisted deposit target ('' = skip the guard)
 * @param {string} p.agentAllowlist comma-separated agent accounts allowed as transfer 'from'
 * @param {string[]} p.routerAddrs  funding_router(s) allowed for grant/pull ([] = router disabled)
 * @param {string} p.exitRouterAddr exit_router allowed for sweep ('' = sweep relaying disabled)
 * @param {string[]} p.agentWasmHashes pinned agent_account wasm hashes (hex) — dynamic-agent
 *                                  transfer fallback, sweep/messenger/agent-action gate, AND the
 *                                  only gate on messenger deposit_for_burn ([] = all disabled)
 * @param {Function} p.getWasmHash  async (contractId) => wasmHashHex|null — required alongside
 *                                  agentWasmHashes/accountWasmHash to use any wasm-pin branch
 * @param {string} p.messengerAddr  CCTP TokenMessengerMinter allowed for deposit_for_burn
 *                                  ('' = messenger sponsorship disabled)
 * @param {object} p.sdk            { TransactionBuilder, FeeBumpTransaction, Keypair, Address,
 *                                    scValToNative }
 * @param {object} p.rpcServer      { sendTransaction, getTransaction }
 * @param {Function} [p.beforeSubmit] optional async () => boolean; called only after
 *                                  assertRelayableTransaction, the replay guard, and the
 *                                  enforcing simulation succeed, immediately before the fee
 *                                  bump is built, signed, and submitted. A false result throws
 *                                  RelaySponsorLimitError and nothing is fee-bumped or sent.
 * @returns {Promise<{ hash, status, relayer }>}
 */
export async function feeBumpAndSubmit({
  xdr,
  secret,
  passphrase,
  expectedNetworkPassphrase = passphrase,
  vaultAddr,
  tokenAddr = '',
  agentAllowlist = '',
  accountWasmHash = '',
  routerAddrs = [],
  exitRouterAddr = '',
  agentWasmHashes = [],
  getWasmHash = null,
  messengerAddr = '',
  currentLedger,
  readAgentScope = null,
  readAccountAuthorization = null,
  sdk,
  rpcServer,
  pollTries = 10,
  pollIntervalMs = 2000,
  beforeSubmit = null,
}) {
  const { TransactionBuilder, FeeBumpTransaction, Keypair } = sdk

  if (!passphrase || passphrase !== expectedNetworkPassphrase) {
    throw new RelayError('relay network passphrase disagrees with canonical deployment facts')
  }
  const inner = TransactionBuilder.fromXDR(xdr, passphrase)
  if (inner instanceof FeeBumpTransaction) {
    throw new RelayError('inner tx is already fee-bumped')
  }
  const kp = Keypair.fromSecret(secret)
  let latestLedger = currentLedger
  if (latestLedger == null && typeof rpcServer.getLatestLedger === 'function') {
    const latest = await rpcServer.getLatestLedger()
    latestLedger = latest?.sequence ?? latest?.seq ?? 0
  }
  let sourceAuthorization
  try {
    sourceAuthorization = await assertTransactionSourceAuthorization(inner, {
      expectedRelayer: kp.publicKey(),
      readAccountAuthorization,
    })
  } catch (error) {
    if (error instanceof OwnerWithdrawAuthorizationError) throw new RelayError(error.message)
    throw error
  }
  await assertRelayableTransaction(inner, {
    sdk,
    vaultAddr,
    tokenAddr,
    routerAddrs,
    exitRouterAddr,
    agentAllowlist,
    accountWasmHash,
    agentWasmHashes,
    messengerAddr,
    getWasmHash,
    networkPassphrase: passphrase,
    expectedNetworkPassphrase,
    expectedRelayer: kp.publicKey(),
    currentLedger: latestLedger ?? 0,
    readAgentScope,
    readAccountAuthorization,
    sourceAuthorization,
  })

  // Replay short-circuit (don't pay to re-broadcast a spent inner tx).
  const innerHash = inner.hash().toString('hex')
  const now = Date.now()
  if (_seen.size > SEEN_MAX) pruneSeen(now)
  const prev = _seen.get(innerHash)
  if (prev) {
    if (prev.state === 'done') return { ...prev.out, duplicate: true }
    throw new RelaySubmissionUnknownError('inner tx already in flight', {
      result: prev.out ?? null,
      httpStatus: 409,
    })
  }
  _seen.set(innerHash, { state: 'in-flight', at: now })

  let submissionStarted = false
  let pendingResult = null
  try {
    // Agent-deposit / owner-C-auth path: the inner tx's source IS the relayer (the client cannot
    // sign as the relayer), so the relay signs the inner envelope here. This is tx-level
    // source/sequence auth only — the action itself is authorized by whichever Soroban auth entry
    // (or, for a G owner, the tx's own source-account credentials) the client already attached;
    // assertRelayableTransaction already bounds what the relayer will sponsor. When the inner
    // source differs (a separate funded source, e.g. the relay smoke), the client already signed
    // it — leave it untouched.
    if (inner.source === kp.publicKey()) inner.sign(kp)
    if (typeof rpcServer.simulateTransaction !== 'function') {
      throw new RelayError('RPC enforcing simulation is unavailable')
    }
    const simulation = await rpcServer.simulateTransaction(inner)
    const isSimulationSuccess = sdk.rpc?.Api?.isSimulationSuccess
    const hasExpectedPayload =
      simulation?.transactionData &&
      simulation?.result &&
      Object.prototype.hasOwnProperty.call(simulation.result, 'retval')
    if (
      typeof isSimulationSuccess !== 'function' ||
      !isSimulationSuccess(simulation) ||
      !hasExpectedPayload
    ) {
      throw new RelayError('RPC enforcing simulation rejected the signed transaction')
    }
    // Cost-bearing path: global daily sponsorship quota is reserved ONLY after the enforced
    // simulation succeeds, and immediately before the fee bump is constructed, signed, and sent.
    // Non-transaction requests (wallet, malformed body, unknown action), rejected tx shapes, and
    // failed simulations never touch it. The callback writes the existing 503 + Retry-After on
    // false (throwing here fails before the fee bump is built or submitted).
    if (beforeSubmit) {
      const allowed = await beforeSubmit()
      if (allowed === false) {
        throw new RelaySponsorLimitError('sponsor quota unavailable')
      }
    }
    const baseFee = (BigInt(inner.fee) + FEE_MARGIN).toString()
    const feeBump = TransactionBuilder.buildFeeBumpTransaction(kp, baseFee, inner, passphrase)
    feeBump.sign(kp)

    submissionStarted = true
    const send = await rpcServer.sendTransaction(feeBump)
    if (send.status === 'ERROR') {
      submissionStarted = false
      throw new RelayError('RPC rejected the fee-bump submission')
    }
    pendingResult = {
      ...(typeof send.hash === 'string' && send.hash.length > 0 ? { hash: send.hash } : {}),
      status: 'PENDING',
      relayer: kp.publicKey(),
    }
    _seen.set(innerHash, { state: 'in-flight', out: pendingResult, at: Date.now() })
    if (!pendingResult.hash) {
      throw new RelaySubmissionUnknownError('RPC submission returned no transaction hash', {
        result: pendingResult,
      })
    }
    const result = await pollResult(rpcServer, send.hash, pollTries, pollIntervalMs)
    const out = { hash: send.hash, status: result.status, relayer: kp.publicKey() }
    _seen.set(innerHash, { state: 'done', out, at: Date.now() })
    return out
  } catch (e) {
    if (e instanceof RelaySubmissionUnknownError) {
      _seen.set(innerHash, { state: 'in-flight', out: e.result ?? pendingResult, at: Date.now() })
      throw e
    }
    if (submissionStarted) {
      const unknown = new RelaySubmissionUnknownError(
        pendingResult
          ? 'RPC polling failed after fee-bump submission'
          : 'RPC submission response was unavailable',
        { result: pendingResult, cause: e }
      )
      _seen.set(innerHash, { state: 'in-flight', out: unknown.result, at: Date.now() })
      throw unknown
    }
    _seen.delete(innerHash) // a proved pre-submit failure may safely permit a genuine retry
    throw e
  }
}

async function readBody(req) {
  if (req.body !== undefined) return req.body
  const chunks = []
  for await (const c of req) chunks.push(c)
  const raw = Buffer.concat(chunks).toString('utf8')
  return raw ? JSON.parse(raw) : {}
}

function bad(res, msg) {
  res.statusCode = 400
  return res.end(JSON.stringify({ error: msg }))
}

// ─── Durable sponsor backstops (D1) ───
// Every sponsored submit burns ~0.1 XLM of treasury funds (FEE_MARGIN), so this handler
// is the cost-bearing path. Both gates below converge on ONE D1 counter
// (vf_cross_rate_limits) shared by all isolates — the per-isolate in-memory Map they
// replace let an isolate fan-out multiply the effective limit.
//
// Fixed-window note: the windows are ALIGNED (floor(now / windowMs) * windowMs), which is
// what makes isolates converge, but alignment does not remove the classic fixed-window
// ~2x boundary burst (15 at the end of one minute + 15 at the start of the next). The
// per-IP tier bounds the sustained rate; the BINDING treasury bound is the global daily
// backstop (worst case ~2x GLOBAL_MAX submits across a day boundary ≈ 200 XLM).
export const STELLAR_RELAY_PER_IP_BUCKET = 'stellar-relay'
export const STELLAR_RELAY_PER_IP_MAX = 15
export const STELLAR_RELAY_PER_IP_WINDOW_MS = 60_000
export const STELLAR_RELAY_GLOBAL_BUCKET = 'stellar-relay:global'
export const STELLAR_RELAY_GLOBAL_KEY = '__global__'
// Testnet-calibrated: ≤1000 sponsored submits/day ≈ ≤100 XLM/day worst case at
// 0.1 XLM/submit. Revisit (and fund the relayer account) before any mainnet use.
export const STELLAR_RELAY_GLOBAL_MAX = 1000
export const STELLAR_RELAY_GLOBAL_WINDOW_MS = 24 * 60 * 60 * 1000

function sponsorHasPagesEnv(req) {
  return req?.env !== undefined && req?.env !== null && typeof req.env === 'object'
}

function sponsorProduction(req) {
  const env = sponsorHasPagesEnv(req) ? req.env : process.env
  const nodeEnv = String(env?.NODE_ENV ?? '').toLowerCase()
  const vercelEnv = String(env?.VERCEL_ENV ?? '').toLowerCase()
  return nodeEnv === 'production' || nodeEnv === 'staging' || vercelEnv === 'production'
}

function ensureRelayRetryAfter(res, fallback = 60) {
  // Every 429/503 on this cost-bearing path must include Retry-After so clients back off
  // instead of hammering; never set a header after the response has already ended.
  if (res?.headersSent || res?.writableEnded) return
  try {
    if (typeof res.getHeader === 'function' && res.getHeader('Retry-After') != null) return
  } catch {
    // Fall through to the plain-object header shape used by unit-test doubles.
  }
  const headers = res?.headers
  if (headers && (headers['Retry-After'] != null || headers['retry-after'] != null)) return
  res.setHeader('Retry-After', String(Math.max(1, Math.ceil(fallback))))
}

function sponsorUnavailable(res) {
  res.statusCode = 503
  res.setHeader('Content-Type', 'application/json')
  res.setHeader('Retry-After', '60')
  res.end(JSON.stringify({ error: 'Sponsor limit unavailable' }))
  return false
}

function validSponsorGlobalRow(row, windowStartMs) {
  if (!row || row.route_bucket !== STELLAR_RELAY_GLOBAL_BUCKET) return false
  if (row.client_ip !== STELLAR_RELAY_GLOBAL_KEY) return false
  const windowStart = Number(row.window_start_ms)
  const count = Number(row.request_count)
  const updatedAt = Number(row.updated_at_ms)
  if (!Number.isSafeInteger(windowStart) || windowStart < 0) return false
  if (!Number.isSafeInteger(count) || count < 1) return false
  if (!Number.isSafeInteger(updatedAt) || updatedAt < 0) return false
  if (windowStart % STELLAR_RELAY_GLOBAL_WINDOW_MS !== 0) return false
  // The requested window, or an existing newer window preserved across clock rollback
  // (which the atomic upsert already incremented — never a fresh row from the future).
  if (windowStart !== windowStartMs && !(windowStart > windowStartMs && count >= 2)) return false
  return true
}

/**
 * Global daily sponsor backstop: at most STELLAR_RELAY_GLOBAL_MAX sponsored submits/day
 * across ALL client IPs and isolates (one D1 row). Denied (budget exhausted) and
 * fail-closed (no VF_DB in Pages/prod/staging, D1 error, malformed row) responses are
 * 503 with Retry-After. Plain non-production Vite development without a D1 binding
 * passes (the durable per-IP gate's memory fallback still bounds local abuse).
 * A denied request still consumed its increment — conservative toward blocking, and the
 * next UTC-day window resets the budget.
 */
export async function checkSponsorGlobalLimit(req, res, { now = Date.now } = {}) {
  const db = sponsorHasPagesEnv(req) ? req.env?.VF_DB : process.env.VF_DB
  if (!db) {
    if (sponsorHasPagesEnv(req) || sponsorProduction(req)) return sponsorUnavailable(res)
    return true
  }
  const nowMs = Number(now())
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) return sponsorUnavailable(res)
  const windowStartMs =
    Math.floor(nowMs / STELLAR_RELAY_GLOBAL_WINDOW_MS) * STELLAR_RELAY_GLOBAL_WINDOW_MS
  let row
  try {
    row = await db
      .prepare(RATE_LIMIT_UPSERT_SQL)
      .bind(STELLAR_RELAY_GLOBAL_BUCKET, STELLAR_RELAY_GLOBAL_KEY, windowStartMs, nowMs)
      .first()
    if (!validSponsorGlobalRow(row, windowStartMs)) throw new Error('malformed sponsor row')
  } catch {
    return sponsorUnavailable(res)
  }
  if (Number(row.request_count) > STELLAR_RELAY_GLOBAL_MAX) {
    const retryAfter = Math.max(
      1,
      Math.ceil((Number(row.window_start_ms) + STELLAR_RELAY_GLOBAL_WINDOW_MS - nowMs) / 1000)
    )
    res.statusCode = 503
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('Retry-After', String(retryAfter))
    res.end(JSON.stringify({ error: 'Sponsor budget exhausted' }))
    return false
  }
  return true
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.statusCode = 405
    return res.end(JSON.stringify({ error: 'Method not allowed' }))
  }
  const headers = req.headers ?? {}
  const runner = !('origin' in headers) && !('referer' in headers) && 'x-vf-runner-key' in headers
  const forbidden = () => {
    res.statusCode = 403
    return res.end(JSON.stringify({ error: 'Forbidden' }))
  }
  if (!runner && !applyCors(req, res)) return
  if (
    runner &&
    (!runnerKeyValid(runtimeEnv(req), headers['x-vf-runner-key']) ||
      !runnerNetworkValid(runtimeEnv(req)))
  )
    return forbidden()
  // ≤15/min/IP, durable across isolates (one D1 counter per IP — an isolate fan-out can
  // no longer multiply the allowance). See the fixed-window note above for the residual
  // ~2x boundary burst. This per-IP tier applies to ALL requests; the global daily sponsor
  // backstop is reserved inside feeBumpAndSubmit for allowlisted transactions only.
  if (
    !(await durableRateLimit(req, res, {
      max: STELLAR_RELAY_PER_IP_MAX,
      windowMs: STELLAR_RELAY_PER_IP_WINDOW_MS,
      bucket: STELLAR_RELAY_PER_IP_BUCKET,
    }))
  ) {
    ensureRelayRetryAfter(res)
    return
  }
  res.setHeader('Content-Type', 'application/json')

  const secret = RELAYER_SECRET(req)
  if (!secret) {
    res.statusCode = 503
    res.setHeader('Retry-After', '60')
    return res.end(JSON.stringify({ error: 'Stellar relay not configured', configured: false }))
  }

  try {
    const relayConfig = loadStellarRelayConfig(runtimeEnv(req))
    let body
    try {
      body = await readBody(req)
    } catch (error) {
      if (error instanceof SyntaxError) return bad(res, 'Invalid request')
      throw error
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return bad(res, 'Invalid request')
    }
    // Dynamic import so a missing package never breaks the vite.config load.
    const mod = await import('@stellar/stellar-sdk')
    const sdk = {
      TransactionBuilder: mod.TransactionBuilder,
      FeeBumpTransaction: mod.FeeBumpTransaction,
      Keypair: mod.Keypair,
      Address: mod.Address,
      scValToNative: mod.scValToNative,
      rpc: mod.rpc,
    }

    const relayerKeypair = mod.Keypair.fromSecret(secret)
    if (
      (runtimeValue(req, 'NODE_ENV') === 'production' ||
        runtimeValue(req, 'NODE_ENV') === 'staging') &&
      relayerKeypair.publicKey() !== STELLAR_RELAY_FACTS.relayerPublic
    ) {
      throw new RelayError('relayer secret disagrees with tracked deployment identity')
    }

    if (runner && body.action !== 'submit') return forbidden()
    if (body.action === 'wallet') {
      return res.end(JSON.stringify({ address: relayerKeypair.publicKey() }))
    }

    // SAK's RelayerClient.sendXdr (kit.createWallet autoSubmit) posts a bare { xdr } with no
    // action field — treat it as a submit. The guard inside feeBumpAndSubmit still applies:
    // only an allowlisted operation shape gets sponsored (assertRelayableTransaction).
    if (body.action === 'submit' || (!body.action && typeof body.xdr === 'string')) {
      if (typeof body.xdr !== 'string' || !body.xdr) return bad(res, 'Invalid xdr')
      const rpcServer = new mod.rpc.Server(relayConfig.rpcUrl)
      if (runner) {
        try {
          await verifyRunnerSubmission({
            sdk: mod,
            env: runtimeEnv(req),
            config: relayConfig,
            source: relayerKeypair.publicKey(),
            encoded: body.xdr,
            server: rpcServer,
          })
        } catch {
          return forbidden()
        }
      }
      // Contract-instance ledger read: instance → executable → wasm hash (hex), null for SACs.
      const getWasmHash = async (contractId) => {
        const entry = await rpcServer.getContractData(
          contractId,
          mod.xdr.ScVal.scvLedgerKeyContractInstance(),
          mod.rpc.Durability.Persistent
        )
        const exec = entry.val.contractData().val().instance().executable()
        if (exec.switch().name !== 'contractExecutableWasm') return null
        return exec.wasmHash().toString('hex')
      }
      const readAgentScope = async (contractId) => {
        const source = await rpcServer.getAccount(relayerKeypair.publicKey())
        const tx = new mod.TransactionBuilder(source, {
          fee: mod.BASE_FEE,
          networkPassphrase: relayConfig.passphrase,
        })
          .addOperation(new mod.Contract(contractId).call('scope_of'))
          .setTimeout(30)
          .build()
        const simulation = await rpcServer.simulateTransaction(tx)
        if (mod.rpc.Api.isSimulationError(simulation) || !simulation.result?.retval) {
          throw new RelayError('agent scope_of simulation failed')
        }
        return mod.scValToNative(simulation.result.retval)
      }
      const readAccountAuthorization = async (account) =>
        accountAuthorizationFromEntry(await rpcServer.getAccountEntry(account))
      try {
        const out = await feeBumpAndSubmit({
          xdr: body.xdr,
          secret,
          passphrase: relayConfig.passphrase,
          expectedNetworkPassphrase: relayConfig.passphrase,
          vaultAddr: relayConfig.vaultAddress,
          tokenAddr: relayConfig.tokenAddress,
          agentAllowlist: AGENT_ALLOWLIST(req),
          accountWasmHash: relayConfig.accountWasmHash,
          routerAddrs: relayConfig.routerAddresses,
          exitRouterAddr: relayConfig.exitRouterAddress,
          agentWasmHashes: relayConfig.agentWasmHashes,
          getWasmHash,
          readAgentScope,
          readAccountAuthorization,
          messengerAddr: TOKEN_MESSENGER(req),
          sdk,
          rpcServer,
          beforeSubmit: () => checkSponsorGlobalLimit(req, res),
        })
        const response = relayResultHttpResponse(out)
        res.statusCode = response.status
        return res.end(JSON.stringify(response.body))
      } catch (e) {
        if (e instanceof RelaySponsorLimitError) return
        if (e instanceof RelaySubmissionUnknownError) {
          const response = relayUnknownHttpResponse(e)
          res.statusCode = response.status
          return res.end(JSON.stringify(response.body))
        }
        if (e instanceof RelayError) {
          const response = relayRefusalHttpResponse(e)
          res.statusCode = response.status
          return res.end(JSON.stringify(response.body))
        }
        throw e
      }
    }

    return bad(res, 'Unknown action')
  } catch {
    console.error('[api/stellar-relay] STELLAR_RELAY_FAILED')
    res.statusCode = 502
    return res.end(JSON.stringify({ error: 'Stellar relay failed', code: 'VF_RELAY_FAILED' }))
  }
}
