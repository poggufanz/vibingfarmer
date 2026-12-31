import { Buffer } from 'buffer'
import { liveLimits, checkMinimum } from '../strategy/liveLimits.js'
import { compilePlaybook } from '../strategy/playbookCompiler.js'

export function harnessFields({ playbook, ceiling, initial, minimum, digest, guard, guardian }) {
  const bounds = liveLimits(playbook, ceiling, initial)
  return {
    playbook: Buffer.from(digest, 'hex'),
    guard,
    guardian,
    max_tranche: bounds.max,
    min_tranche: checkMinimum(minimum, bounds),
    min_interval_s: BigInt(playbook.limits.minIntervalSeconds),
    max_util_bps: playbook.limits.maxPoolUtilizationBps,
    ladder: playbook.ladder.map((s) => ({
      cap_bps: s.capBps,
      min_runs: s.minRuns,
      min_age_s: BigInt(s.minAgeSeconds),
    })),
  }
}
export function encodeField(sdk, value, key = '') {
  const { xdr, nativeToScVal, Address } = sdk
  if (typeof value === 'boolean') return xdr.ScVal.scvBool(value)
  if (Array.isArray(value)) return xdr.ScVal.scvVec(value.map((v) => encodeField(sdk, v)))
  if (value instanceof Uint8Array) return xdr.ScVal.scvBytes(value)
  if (typeof value === 'object')
    return xdr.ScVal.scvMap(
      Object.keys(value)
        .sort()
        .map(
          (k) =>
            new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: encodeField(sdk, value[k], k) })
        )
    )
  if (typeof value === 'string') return Address.fromString(value).toScVal()
  return nativeToScVal(value, {
    type:
      typeof value === 'number'
        ? 'u32'
        : ['min_interval_s', 'min_age_s', 'period_duration', 'expiry'].includes(key)
          ? 'u64'
          : 'i128',
  })
}

// A relay hash identifies the outer fee bump. A retry must still match the exact
// inner transaction the wallet signed, even if the page reloaded during polling.
export async function readOwnerReceipt({ sdk, server, hash, innerHash }) {
  if (!/^[a-f0-9]{64}$/.test(hash || '') || !/^[a-f0-9]{64}$/.test(innerHash || ''))
    return 'PENDING'
  const result = await server.getTransaction(hash)
  if (!['SUCCESS', 'FAILED'].includes(result.status)) return 'PENDING'
  if (!result.envelopeXdr) return 'PENDING'
  try {
    const outer = sdk.TransactionBuilder.fromXDR(
      result.envelopeXdr?.toXDR?.('base64') ?? result.envelopeXdr,
      sdk.Networks.TESTNET
    )
    if (
      outer.hash().toString('hex') !== hash ||
      (outer.innerTransaction ?? outer).hash().toString('hex') !== innerHash
    )
      return 'MISMATCH'
    return result.status
  } catch {
    return 'MISMATCH'
  }
}

export async function executeOwnerAction({
  sdk,
  server,
  sign,
  relay,
  config,
  action,
  owner,
  grant,
  keys,
  playbook,
  digest,
  minimum,
  ceiling,
  level,
  signal,
  onWithdrawalPending,
  resumeXdr,
}) {
  const { router, guard, vault, token } = config
  const id = grant && Buffer.from(grant.permission_id, 'hex')
  const creation = action === 'grant_h'
  const withdrawal = action === 'owner_withdraw'
  let args
  if (creation || action === 'set_playbook') {
    const compiled = await compilePlaybook(playbook)
    if (!compiled.ok || compiled.digest !== digest)
      throw new Error('Playbook changed. Prove again.')
    const harness = harnessFields({
      playbook,
      ceiling,
      minimum,
      initial: grant?.initial_per_execution_max_units,
      guardian: grant?.guardian_address ?? owner,
      guard,
      digest,
    })
    if (creation) {
      const { sequence } = await server.getLatestLedger()
      const init = {
        signer: Buffer.from(keys.entry_public_key_hex, 'hex'),
        exit_signer: Buffer.from(keys.exit_public_key_hex, 'hex'),
        salt: crypto.getRandomValues(new Uint8Array(32)),
        cap: BigInt(ceiling),
        token,
        target: vault,
        kind: 0,
        mint_recipient: new Uint8Array(32),
        destination_domain: 0,
        period_duration: 86400n,
        expiry: BigInt(Math.floor(Date.now() / 1000) + 86400),
      }
      args = [owner, token, BigInt(ceiling), sequence + 17280, harness, [init]]
    } else args = [id, harness]
  } else
    args = {
      pause: [id, owner],
      unpause: [id],
      lower: [id, level, owner],
      revoke_h: [id],
      owner_withdraw: [owner],
    }[action]
  const contract = action === 'owner_withdraw' ? grant.agent_address : router
  const expectedOperation = new sdk.Contract(contract).call(
    action,
    ...args.map((v) => encodeField(sdk, v))
  )
  let signed
  let inner
  if (resumeXdr) {
    if (!withdrawal) throw new Error('Only owner withdrawal can resume a signed envelope')
    signed = resumeXdr
    inner = sdk.TransactionBuilder.fromXDR(signed, sdk.Networks.TESTNET)
  } else {
    const tx = new sdk.TransactionBuilder(await server.getAccount(owner), {
      fee: sdk.BASE_FEE,
      networkPassphrase: sdk.Networks.TESTNET,
    })
      .addOperation(expectedOperation)
      .setTimeout(120)
      .build()
    const prepared = await server.prepareTransaction(tx)
    signal?.throwIfAborted()
    signed = await sign(prepared.toXDR())
    inner = sdk.TransactionBuilder.fromXDR(signed, sdk.Networks.TESTNET)
    if (!inner.hash().equals(prepared.hash())) throw Error('Wallet transaction mismatch')
  }
  if (
    inner.source !== owner ||
    inner.operations.length !== 1 ||
    !inner.operations[0].func
      .toXDR()
      .equals(expectedOperation.body().invokeHostFunctionOp().hostFunction().toXDR()) ||
    !inner.signatures.some((s) =>
      sdk.Keypair.fromPublicKey(owner).verify(inner.hash(), s.signature())
    )
  )
    throw Error('Wallet transaction mismatch')
  const innerHash = inner.hash().toString('hex')
  const validHash = (hash) => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash)
  if (withdrawal && !resumeXdr) onWithdrawalPending?.({ hash: null, innerHash, xdr: signed })
  let receipt
  try {
    receipt = await relay({ xdr: signed })
  } catch (error) {
    if (withdrawal && error?.code === 'VF_SUBMISSION_UNKNOWN' && validHash(error.result?.hash))
      onWithdrawalPending?.({ hash: error.result.hash, innerHash, xdr: signed })
    else if (withdrawal && (error?.name === 'RelayRejectedError' || error?.status === 400))
      onWithdrawalPending?.(null)
    throw error
  }
  if (!validHash(receipt?.hash)) {
    if (withdrawal && receipt === null) onWithdrawalPending?.(null)
    throw new Error('Missing transaction receipt')
  }
  const pending = { hash: receipt.hash, innerHash, xdr: signed }
  if (withdrawal) onWithdrawalPending?.(pending)
  for (let i = 0; i < 10; i++) {
    const status = await readOwnerReceipt({ sdk, server, ...pending })
    if (status === 'SUCCESS') return receipt.hash
    if (status === 'FAILED' || status === 'MISMATCH') {
      if (withdrawal) onWithdrawalPending?.(null)
      if (status === 'MISMATCH') throw Error('Transaction receipt mismatch')
      break
    }
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  throw new Error('Transaction not confirmed. Check the ledger before retrying.')
}
