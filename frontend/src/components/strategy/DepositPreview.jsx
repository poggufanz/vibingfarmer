import { formatAssetUnits } from '../../money/assetUnits.js'
import { computeDepositPreview } from '../../strategy/depositPreview.js'
import { SOROBAN_DECIMALS } from '../../stellar/config.js'

export function DepositPreview({ amount, totalShares, totalAssets, yieldView, liveApr }) {
  // Supply APR is indicative. Never substitute it for a verified net APY.
  const indicative =
    liveApr?.state === 'live' && Number.isFinite(liveApr.aprPct)
      ? {
          state: 'estimated',
          source: 'estimateSupplyAprBps',
          aprBps: liveApr.aprPct * 100,
          asOf: liveApr.asOf,
        }
      : null
  const preview = computeDepositPreview({
    amountUnits: amount?.units,
    totalShares,
    totalAssets,
    yieldView: yieldView?.state === 'live' ? yieldView : indicative,
  })
  const { netApy, vaultFeeBps } = preview
  const verified = netApy.state === 'known' && netApy.kind === 'live' && !netApy.isEstimated
  return (
    <section className="vf-deposit-preview" aria-labelledby="deposit-preview-heading">
      <h3 id="deposit-preview-heading">Deposit preview</h3>
      <dl className="vf-values">
        <div>
          <dt>Net APY</dt>
          <dd>{verified ? `${netApy.apy}%` : 'Unavailable'}</dd>
        </div>
        {/* Kept while the rate is still loading, so its arrival never pushes the page down. */}
        {!verified && (
          <div>
            <dt>Indicative APR</dt>
            <dd>
              {netApy.state === 'known' && netApy.isEstimated
                ? `${netApy.apy.toLocaleString('en-US', { maximumFractionDigits: 4 })}%`
                : 'Unavailable'}
            </dd>
          </div>
        )}
        <div>
          <dt>Vault fee</dt>
          <dd>{Number.isFinite(vaultFeeBps) ? `${vaultFeeBps / 100}%` : 'Unavailable'}</dd>
        </div>
        <div>
          <dt>Estimated shares</dt>
          <dd>
            {preview.state === 'known'
              ? formatAssetUnits(preview.estimatedSharesUnits, SOROBAN_DECIMALS)
              : 'Unavailable'}
          </dd>
        </div>
        <div>
          <dt>Network fee</dt>
          <dd>{preview.networkFee === 'sponsored-by-relay' ? 'Sponsored' : 'Unavailable'}</dd>
        </div>
      </dl>
      {preview.externalSlippageNote === 'not-included' && (
        <p className="vf-hint">
          Estimate excludes slippage. Only approved actions qualify for fee sponsorship.
        </p>
      )}
    </section>
  )
}
