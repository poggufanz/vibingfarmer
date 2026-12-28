// Portfolio and funding controls. Per-agent limits and protection live on Crew.
import { useRef } from 'react'
import './my-money.css'
import { ActiveGrantCard } from './ActiveGrantCard.jsx'
import { LiveYieldCard } from './LiveYieldCard.jsx'
import { usePocketTransition } from '../../design/usePocketTransition.js'
import { MoneyHero, toMoneyFactView } from './MoneyHero.jsx'
import { PositionList } from './PositionList.jsx'
import { WorkspaceIntro } from '../WorkspaceIntro.jsx'
import { TechnicalMoneyDetails } from './TechnicalMoneyDetails.jsx'
import { formatAssetUnits } from '../../money/assetUnits.js'
import { describePnlLedger } from '../../money/pnlClient.js'
import { SolidIcon } from '../shell/SolidIcon.jsx'

// Shown only once the chain has confirmed there is no approval, never while that is unknown.
function NoAccessCard({ onPlan }) {
  return (
    <section className="pc-money-section vo-access" aria-labelledby="no-access-heading">
      <header>
        <h2 id="no-access-heading">Crew access</h2>
        <span className="vo-chip">Off</span>
      </header>
      <div className="pc-money-panel">
        <p className="vo-note">
          Your crew can’t move new funds. One signature sets a budget and an end date for all of
          them.
        </p>
        <button type="button" className="pc-button pc-button--secondary" onClick={onPlan}>
          <SolidIcon name="signature" size={18} />
          Set a budget
        </button>
      </div>
    </section>
  )
}

function basePositionAmount(position) {
  const rawUnits = position?.assets
  const units = typeof rawUnits === 'bigint' ? rawUnits.toString() : rawUnits
  if (typeof units !== 'string' || !/^\d+$/.test(units)) return 'Balance unavailable'
  const decimals =
    Number.isInteger(position?.decimals) && position.decimals >= 0 ? position.decimals : 6
  const token =
    typeof position?.token === 'string' && position.token.trim() ? position.token : 'USDC'
  try {
    return `${formatAssetUnits(units, decimals)} ${token}`
  } catch {
    return 'Balance unavailable'
  }
}

export function MyMoneyRoute({
  model,
  agents = [],
  personaByAddress = null,
  onAction,
  onOpenCrew,
  onRecoverBase,
  // P1 G5: the persistent grant widget's view-model (money/activeGrant.js) + its one-signature
  // revoke wiring. `grant` defaults to null = no active grant = the card renders nothing.
  grant = null,
  onRevokeGrant,
  revokePending = false,
  revokeError = null,
  // G2 follow-up: P0's live supply-APR + PPS series (money/liveYield.js), loaded by the app
  // controller. Null-safe: the card renders honest unavailable states on its own.
  liveYield = null,
  actionPending = false,
  baseActionsAvailable = false,
  baseBindingDetected = false,
  baseUnavailableReason = null,
  baseActionError = null,
  basePlan = null,
  pnlLedger = null,
  nowMs,
}) {
  // 2026-08-02 polish (motion pass): one restrained section entrance (the shared
  // usePocketTransition treatment StartStage already uses -- 0.32s power3.out, y:8, stagger
  // 0.04, reduced-motion = instant), keyed on the money MODEL STATE so it only replays when the
  // underlying state genuinely changes (loading -> current -> stale...), never on an interval or
  // a re-render. Sections opt in via their own root `data-pocket-enter` attributes.
  const stackRef = useRef(null)
  usePocketTransition(stackRef, model?.state ?? 'unknown')
  if (model?.state === 'disconnected') {
    return (
      <WorkspaceIntro
        page="overview"
        onConnect={() => onAction?.('connect-wallet')}
        onPlan={() => onAction?.('deposit')}
        pending={actionPending}
      />
    )
  }
  const factView = toMoneyFactView(model)
  const pnl = describePnlLedger(pnlLedger)
  const showBaseRecovery =
    baseActionsAvailable === true ||
    baseBindingDetected === true ||
    (Array.isArray(basePlan?.positions) && basePlan.positions.length > 0)

  return (
    <div className="pc-route pc-my-money-route">
      <div className="pc-route-stack" ref={stackRef}>
        <header className="pc-route-header">
          <h1 className="pc-route-title">Overview</h1>
          <span className="vf-network">Stellar testnet</span>
        </header>

        <div className="vo-grid">
          <div className="vo-balance">
            <MoneyHero
              model={model}
              factView={factView}
              onAction={onAction}
              actionPending={actionPending}
            />
            <LiveYieldCard
              liveApr={liveYield?.liveApr ?? null}
              series={liveYield?.series ?? []}
              nowMs={nowMs}
              collectionState={model?.state}
            />
          </div>
          <ActiveGrantCard
            grant={grant}
            onRevoke={onRevokeGrant}
            revokePending={revokePending}
            revokeError={revokeError}
          />
          {grant?.state === 'none' && <NoAccessCard onPlan={() => onAction?.('deposit')} />}
        </div>
        <PositionList
          agents={agents}
          unattributed={model?.unattributed}
          collectionState={model?.state}
          factView={factView}
          personaByAddress={personaByAddress}
          onOpenCrew={onOpenCrew}
        />

        {pnlLedger && (
          <section
            className="pc-money-section"
            aria-labelledby="pnl-ledger-heading"
            data-pocket-enter
          >
            <header>
              <h2 id="pnl-ledger-heading">Principal and PnL</h2>
              <p className="pc-money-section-lede">
                Recorded deposits and withdrawals from the account ledger.
              </p>
            </header>
            <div className="pc-money-panel">
              <dl className="pc-readouts">
                <div className="pc-readout">
                  <dt>Principal remaining</dt>
                  <dd>{pnl.principal ?? 'Unavailable'}</dd>
                </div>
                <div className="pc-readout">
                  <dt>Realized PnL</dt>
                  <dd>{pnl.realized ?? 'Unavailable'}</dd>
                </div>
                <div className="pc-readout">
                  <dt>Ledger coverage</dt>
                  <dd>{pnlLedger.coverage?.status || 'Unavailable'}</dd>
                </div>
              </dl>
              {pnlLedger.coverage?.status !== 'complete' && (
                <p className="pc-money-footnote">
                  The ledger is still being indexed. Amounts stay unavailable until coverage is
                  complete.
                </p>
              )}
            </div>
          </section>
        )}

        {(basePlan?.positions?.length ?? 0) > 0 && (
          <section
            className="pc-money-section"
            aria-labelledby="base-history-heading"
            data-pocket-enter
          >
            <header>
              <h2 id="base-history-heading">Historical Base positions</h2>
            </header>
            <div className="pc-money-panel">
              {!basePlan.available && basePlan.unavailableReason && (
                <p id="base-history-unavailable" role="status">
                  {basePlan.unavailableReason}
                </p>
              )}
              <ul className="pc-position-list">
                {basePlan.positions.map((position) => (
                  <li className="pc-position-row" key={position.pool}>
                    <strong>Base</strong>
                    <span>{position.poolName || position.pool}</span>
                    <span className="pc-money">{basePositionAmount(position)}</span>
                  </li>
                ))}
              </ul>
            </div>
          </section>
        )}

        <TechnicalMoneyDetails model={model} factView={factView} agents={agents} />
        {showBaseRecovery && (
          <section
            className="pc-money-section"
            aria-labelledby="recover-base-heading"
            data-pocket-enter
          >
            <header>
              <h2 id="recover-base-heading">Recover a Base account</h2>
            </header>
            <div className="pc-money-panel">
              <p>
                {(basePlan?.positions?.length ?? 0) > 0
                  ? 'Historical Base balances stay visible here. Recovery remains a separate owner action.'
                  : 'Settled USDC on Base from a previous device or browser? Check for it here. This device has no local Base record yet.'}
              </p>
              {!baseActionsAvailable && baseUnavailableReason && (
                <p id="recover-base-unavailable" role="status">
                  {baseUnavailableReason}
                </p>
              )}
              {baseActionError && baseActionError !== baseUnavailableReason && (
                <p role="alert">{baseActionError}</p>
              )}
              <button
                type="button"
                className="pc-button pc-button--secondary"
                disabled={actionPending || !baseActionsAvailable}
                aria-describedby={
                  !baseActionsAvailable && baseUnavailableReason
                    ? 'recover-base-unavailable'
                    : undefined
                }
                onClick={() => {
                  if (baseActionsAvailable) onRecoverBase?.()
                }}
              >
                Recover Base account
              </button>
            </div>
          </section>
        )}
      </div>
    </div>
  )
}
