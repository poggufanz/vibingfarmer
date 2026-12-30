import { useEffect, useRef, useState } from 'react'
import {
  HARNESS_ROUTER,
  HARNESS_GUARD,
  SOROBAN_ACTIVE_VAULT_ADDRESS,
  SOROBAN_BLEND_USDC_ADDRESS,
  SOROBAN_RPC_URL,
  NETWORK_PASSPHRASE,
} from '../../stellar/config.js'
import { liveLimits, checkMinimum } from '../../strategy/liveLimits.js'
const defaults = {
  // Enable only alongside reviewed router deployment and session-agent WASM pins.
  pinsVerified: false,
  router: HARNESS_ROUTER,
  guard: HARNESS_GUARD,
  vault: SOROBAN_ACTIVE_VAULT_ADDRESS,
  token: SOROBAN_BLEND_USDC_ADDRESS,
}
const validHash = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const validReceipt = (r) => {
  if (validHash(r?.innerHash)) {
    return (
      (r.hash === undefined || r.hash === null || validHash(r.hash)) &&
      (r.xdr === undefined || typeof r.xdr === 'string')
    )
  }
  // A legacy outer-only receipt can still be sent to the server for proof. It cannot be
  // polled client-side, so new ambiguous submissions always include innerHash and xdr.
  return validHash(r?.hash) && r?.innerHash === undefined
}
function testnetServer(sdk) {
  if (NETWORK_PASSPHRASE !== sdk.Networks.TESTNET) throw new Error('Testnet only')
  return new sdk.rpc.Server(SOROBAN_RPC_URL, { timeout: 10000 })
}
async function checkWithdrawal(receipt) {
  const [sdk, { readOwnerReceipt }] = await Promise.all([
    import('@stellar/stellar-sdk'),
    import('../../stellar/harnessTx.js'),
  ])
  return readOwnerReceipt({ ...receipt, sdk, server: testnetServer(sdk) })
}
async function transact(params) {
  const [sdk, { signTxXdr }, { submitViaRelay }, { executeOwnerAction }] = await Promise.all([
    import('@stellar/stellar-sdk'),
    import('../../stellar/walletKit.js'),
    import('../../stellar/relay.js'),
    import('../../stellar/harnessTx.js'),
  ])
  return executeOwnerAction({
    ...params,
    sdk,
    server: testnetServer(sdk),
    sign: signTxXdr,
    relay: submitViaRelay,
  })
}
export function LivePanel({
  api,
  jwt,
  owner,
  output,
  config = defaults,
  send = transact,
  recheck = checkWithdrawal,
}) {
  const [ceiling, setCeiling] = useState(''),
    [minimum, setMinimum] = useState(''),
    [mode, setMode] = useState('rules-only')
  const [busy, setBusy] = useState(false),
    [message, setMessage] = useState(''),
    [grants, setGrants] = useState([])
  const deployed = Boolean(
    config.pinsVerified === true &&
    config.router &&
    config.guard &&
    NETWORK_PASSPHRASE === 'Test SDF Network ; September 2015'
  )
  const digest = output?.compiled?.digest,
    playbook = output?.playbook
  const eligible = mode === 'rules-only' ? output?.rules?.eligible : output?.model?.eligible
  const updateCheck = useRef(null)
  useEffect(() => () => updateCheck.current?.abort(), [owner, jwt, digest, grants, minimum])
  useEffect(() => {
    let active = true
    if (jwt && api.listGrants)
      api
        .listGrants(jwt)
        .then((r) => {
          if (active) setGrants(r.grants ?? [])
        })
        .catch(() => {
          if (active) setMessage('Could not load grants.')
        })
    return () => {
      active = false
    }
  }, [api, jwt])
  function projection(g) {
    try {
      const bounds = liveLimits(
        playbook,
        g?.mandate_ceiling_units ?? ceiling,
        g?.initial_per_execution_max_units
      )
      let valid = false
      try {
        valid = !!checkMinimum(minimum, bounds)
      } catch {
        valid = false
      }
      return {
        valid,
        note:
          'Maximum tranche ' +
          bounds.max +
          ' · Effective maximum ' +
          bounds.effective +
          ' · Level 0 cap ' +
          bounds.levelZero +
          ' · Minimum allowed from 1 to ' +
          bounds.minimumLimit,
      }
    } catch {
      return { valid: false, note: 'Use a compatible playbook and a positive budget.' }
    }
  }
  const [pending, setPending] = useState({})
  const withdrawalKey = (g) => ['vf.withdrawal', owner, g.permission_id, g.agent_address].join('.')
  function pendingReceipt(g) {
    const key = withdrawalKey(g)
    if (Object.hasOwn(pending, key)) return pending[key]
    try {
      const receipt = JSON.parse(sessionStorage.getItem(key))
      return validReceipt(receipt) ? receipt : null
    } catch {
      return null
    }
  }
  function remember(g, receipt) {
    const key = withdrawalKey(g)
    setPending((prev) => ({ ...prev, [key]: receipt }))
    try {
      if (receipt) sessionStorage.setItem(key, JSON.stringify(receipt))
      else sessionStorage.removeItem(key)
    } catch {
      /* In-memory retry remains available. */
    }
  }
  async function act(action, grant) {
    setBusy(true)
    setMessage('')
    const withdrawal = action === 'owner_withdraw'
    let receipt = withdrawal ? pendingReceipt(grant) : null
    const saveReceipt = (next) => {
      if (next !== null && !validReceipt(next)) throw new Error('Invalid withdrawal receipt')
      receipt = next
      remember(grant, next)
    }
    let checking = action === 'set_playbook'
    try {
      const body = { playbook_digest: digest, mode: grant?.mode ?? mode }
      if (
        (withdrawal || checking) &&
        (!jwt || !owner || grant.owner !== owner || !validHash(grant.permission_id))
      )
        throw new Error('Invalid grant identity')
      if (withdrawal && !grant.agent_address) throw new Error('Missing withdrawal agent')
      const controller = checking ? new AbortController() : null
      if (controller) {
        if (!validHash(digest) || !['rules-only', 'with-model'].includes(grant.mode))
          throw new Error('Invalid playbook request')
        updateCheck.current = controller
        const result = await api.checkPlaybook(jwt, grant.permission_id, body)
        if (
          controller.signal.aborted ||
          result?.allowed !== true ||
          result.owner !== owner ||
          result.permission_id !== grant.permission_id ||
          result.mode !== grant.mode ||
          result.playbook_digest !== digest
        )
          throw new Error('Playbook verification failed')
        checking = false
      }
      if (receipt?.innerHash) {
        if (receipt.hash) {
          const status = await recheck(receipt)
          if (status === 'FAILED' || status === 'MISMATCH') saveReceipt(null)
          if (status !== 'SUCCESS') throw new Error('Withdrawal not verified')
        } else if (!receipt.xdr) {
          throw new Error('Withdrawal envelope unavailable')
        }
      }
      const keys = action === 'grant_h' ? await api.issueSigners(jwt, body) : undefined
      const level = 0
      const hash =
        receipt?.hash ||
        (await send({
          action,
          owner,
          grant,
          keys,
          config,
          playbook,
          digest,
          minimum,
          ceiling: grant?.mandate_ceiling_units ?? ceiling,
          level,
          signal: controller?.signal,
          resumeXdr: withdrawal && !receipt?.hash ? receipt?.xdr : undefined,
          onWithdrawalPending: withdrawal ? saveReceipt : undefined,
        }))
      if (keys)
        await api.registerGrant(jwt, {
          ...body,
          signer_set_id: keys.signer_set_id,
          grant_tx_hash: hash,
        })
      else {
        if (withdrawal) {
          // The signed envelope now matches. Only the server-side proof is outstanding.
          saveReceipt({ hash })
        }
        const synced = await api.syncAction(jwt, grant.permission_id, {
          ...body,
          action,
          tx_hash: hash,
          level,
        })
        if (withdrawal) {
          if (
            synced?.permission_id !== grant.permission_id ||
            synced.tx_hash !== hash ||
            typeof synced.swept_amount_units !== 'string' ||
            !/^[1-9][0-9]{0,38}$/.test(synced.swept_amount_units) ||
            BigInt(synced.swept_amount_units) >= 1n << 127n
          )
            throw new Error('Invalid withdrawal proof')
          saveReceipt(null)
        }
      }
      setGrants((await api.listGrants(jwt)).grants)
      setMessage('Transaction confirmed.')
    } catch {
      if (checking)
        setMessage(
          'Could not verify this playbook for the grant. Run proof again or choose an approved version.'
        )
      else if (receipt)
        setMessage('Withdrawal verification pending. Retry sync without signing again.')
      else
        setMessage(
          'Could not confirm or sync the transaction. Check the ledger before trying again.'
        )
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="prove-plate prove-live">
      <h2 className="prove-plate-title">Activate on testnet</h2>
      {!deployed && config.router && config.guard && (
        <p>Router and agent WASM verification is pending.</p>
      )}
      {(!config.router || !config.guard) && (
        <p>Stage 3 harness router and pool guard contracts are not deployed on testnet yet</p>
      )}
      {deployed && (
        <>
          <p>
            One wallet signature grants up to 17,280 ledgers of access. Agent signing expires after
            24 hours. All amounts use USDC base units.
          </p>
          <label>
            Mode
            <select value={mode} onChange={(e) => setMode(e.target.value)}>
              <option>rules-only</option>
              <option>with-model</option>
            </select>
          </label>
          <label>
            Mandate ceiling
            <input
              inputMode="numeric"
              value={ceiling}
              onChange={(e) => setCeiling(e.target.value)}
            />
          </label>
          <label>
            Minimum tranche
            <input
              inputMode="numeric"
              value={minimum}
              onChange={(e) => setMinimum(e.target.value)}
            />
          </label>
          <p>{projection().note}</p>
        </>
      )}
      <button
        disabled={!deployed || busy || !jwt || !eligible || !projection().valid}
        onClick={() => act('grant_h')}
      >
        Activate on testnet
      </button>
      <h2 className="prove-plate-title">Active grants &amp; live runs</h2>
      {message && <p role="status">{message}</p>}
      {!jwt ? (
        <p>Sign in through Prove to view your grants.</p>
      ) : (
        <button
          disabled={busy}
          onClick={() =>
            api
              .listGrants(jwt)
              .then((r) => setGrants(r.grants ?? []))
              .catch(() => setMessage('Could not load grants.'))
          }
        >
          Refresh grants
        </button>
      )}
      {grants.map((g) => (
        <article key={g.permission_id}>
          <h3>
            {pendingReceipt(g)
              ? 'Withdrawal verification pending'
              : g.agent_revoked
                ? 'Agent revoked · Router ' + g.router_status
                : g.status}{' '}
            · {g.permission_id}
          </h3>
          <p>
            Authority{' '}
            {g.authority
              ? 'level ' +
                g.authority.level +
                ' · Remaining in level ' +
                g.authority.remaining_in_level +
                ' · Remaining mandate ' +
                g.authority.remaining_in_mandate +
                ' · Next entry ' +
                new Date(Number(g.authority.next_enter_ts) * 1000).toLocaleString('en-US')
              : 'unavailable'}
          </p>
          <p>{projection(g).note}</p>
          {Object.entries({
            pause: 'Pause',
            unpause: 'Unpause',
            lower: 'Lower level to 0',
            set_playbook: 'Update / Rollback playbook',
            revoke_h: 'Revoke',
            owner_withdraw: 'Emergency withdraw',
          }).map(([action, label]) => (
            <button
              key={action}
              disabled={
                busy ||
                (action !== 'owner_withdraw' &&
                  (pendingReceipt(g) ||
                    !deployed ||
                    g.status === 'revoked' ||
                    (action === 'set_playbook' && !projection(g).valid)))
              }
              onClick={() => act(action, g)}
            >
              {action === 'owner_withdraw' && pendingReceipt(g) ? 'Retry withdrawal sync' : label}
            </button>
          ))}
          {g.runs.map((r) => (
            <p key={r.run_id}>
              {r.status} · Decision {r.decision_digest} · Transaction {r.tx_hash}
              <br />
              {r.events.map((e) => e.step + ' ' + e.status).join(' → ')}
            </p>
          ))}
        </article>
      ))}
    </section>
  )
}
