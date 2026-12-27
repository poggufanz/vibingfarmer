import { useEffect, useRef, useState } from 'react'
import { startVisibilityPolling } from '../async/visibilityPolling.js'
import { readTokenBalance } from '../stellar/agentDeposit.js'
import { readTotalAssets, readTotalShares } from '../stellar/vaultReads.js'
import { getTestUsdc } from '../wallet/faucet.js'
import { formatAssetUnits } from '../money/assetUnits.js'

const EMPTY = { status: 'idle', message: '' }
const UNAVAILABLE = { state: 'unavailable', units: null }

export function faucetFeedback(result, now = Date.now()) {
  const code = result?.code ?? result?.error?.code ?? null
  const amount =
    typeof result?.dispensed === 'bigint' && result.dispensed > 0n
      ? formatAssetUnits(result.dispensed, 7)
      : null
  const completed = amount ? `${amount} testnet USDC sent to your wallet.` : ''
  const reasons = {
    NO_USDC_TRUSTLINE:
      'Enable the testnet USDC trustline in your wallet or use VF Wallet. This request didn’t count toward your daily limit.',
    FAUCET_RECIPIENT_DAILY_CAP: 'This wallet has reached its daily testnet limit.',
    FAUCET_RATE_LIMITED: 'Too many faucet requests. Please wait before trying again.',
    FAUCET_GLOBAL_DAILY_CAP: 'The faucet has reached its daily limit.',
    FAUCET_NOT_CONFIGURED: 'The faucet is not available on this network.',
    FAUCET_UNAVAILABLE: 'The faucet is temporarily unavailable. Try again later.',
    VF_FAUCET_UNCONFIRMED:
      'The transfer hasn’t been confirmed. Check your wallet before trying again.',
  }
  if (amount && !result.capped) return { status: 'success', message: completed }
  const delay = Number(result?.retryAfterSeconds)
  const reason =
    reasons[code] ??
    (result?.capped
      ? 'The faucet limit has been reached.'
      : 'We couldn’t confirm a transfer. Check your balance before trying again.')
  return {
    status: amount ? 'partial' : 'error',
    message: [completed, reason].filter(Boolean).join(' '),
    retryAt: Number.isSafeInteger(delay) && delay > 0 ? now + delay * 1000 : null,
  }
}

export function useTestnetFunding({ account, planning, onboarding }) {
  const owner = account?.address
  const epoch = account?.epoch
  const [reads, setReads] = useState(null)
  const [feedback, setFeedback] = useState(null)
  const [revision, refresh] = useState(0)
  const request = useRef(null)
  const current = useRef(null)
  current.current = { owner, epoch }
  const visible = planning || onboarding
  useEffect(() => {
    let cancelled = false
    setReads(null)
    if (!visible || (!owner && !planning)) return
    const stop = startVisibilityPolling({
      immediate: true,
      intervalMs: 30000,
      async run() {
        const [balance, shares, assets] = await Promise.allSettled([
          owner ? readTokenBalance(owner) : null,
          planning ? readTotalShares() : null,
          planning ? readTotalAssets() : null,
        ])
        if (cancelled) return
        const units = balance.value
        setReads({
          owner,
          epoch,
          planning,
          walletBalanceUnits:
            typeof units === 'bigint' && units >= 0n ? { state: 'known', units } : UNAVAILABLE,
          vaultTotalShares: shares.value ?? null,
          vaultTotalAssets: assets.value ?? null,
        })
      },
    })
    return () => {
      cancelled = true
      stop()
    }
  }, [owner, epoch, visible, planning, revision])

  useEffect(() => {
    request.current = null
    setFeedback(null)
  }, [owner, epoch])

  const funding =
    feedback?.owner === owner && feedback?.epoch === epoch ? feedback?.value || EMPTY : EMPTY
  const refreshBalance = () => refresh((value) => value + 1)
  async function requestFunds() {
    if (request.current || !owner || funding.retryAt > Date.now()) return
    const token = {}
    request.current = token
    const publish = (value) => {
      if (
        request.current === token &&
        current.current.owner === owner &&
        current.current.epoch === epoch
      ) {
        setFeedback({ owner, epoch, value })
      }
    }
    publish({ status: 'pending', message: 'Waiting for the testnet transfer to confirm…' })
    try {
      const result = await getTestUsdc({ to: owner })
      publish(faucetFeedback(result))
      if (request.current === token && result.dispensed > 0n) refreshBalance()
    } catch (error) {
      publish(faucetFeedback(error))
    } finally {
      if (request.current === token) request.current = null
    }
  }
  const scoped =
    reads && reads.owner === owner && reads.epoch === epoch && reads.planning === planning
      ? reads
      : null
  return {
    walletBalanceUnits:
      scoped?.walletBalanceUnits ?? (owner ? { state: 'loading', units: null } : UNAVAILABLE),
    vaultTotalShares: scoped?.vaultTotalShares ?? null,
    vaultTotalAssets: scoped?.vaultTotalAssets ?? null,
    funding,
    requestFunds,
    refreshBalance,
  }
}
