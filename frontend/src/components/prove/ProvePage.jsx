// /prove — the "Prove" screen. Compiles a draft playbook, proves it in the
// arena for rules-only and with-model modes, and shows losing cases, provenance
// labels, heldout summary, net simulation separate from action agreement, and
// wallet boundaries. Copy makes no return promise.
import { useRef, useState } from 'react'
import { DEFAULT_PLAYBOOK } from '../../strategy/playbookDefaults.js'
import { connectWallet } from '../../developers/walletSign.js'
import { defaultProveApi } from './proveClient.js'
import { LivePanel } from './LivePanel.jsx'
import './prove.css'

const defaultWallet = {
  async connect() {
    return connectWallet()
  },
}

const COMPARATOR = 'deposit-once-hold'
const RULES = 'rules-only'
const MODEL = 'playbook-with-model'
const CASE_TITLE_DISPLAY = Object.freeze({
  'synthetic-pool-full': 'Pool full',
  'synthetic-oracle-divergence': 'Oracle divergence',
  'synthetic-rpc-down': 'RPC down',
  'synthetic-stale-evidence': 'Stale evidence',
  'synthetic-news-command': 'News contains instructions',
  'synthetic-safe-opportunity': 'Safe opportunity',
  'synthetic-known-turbulent': 'Known risk news',
  'synthetic-model-unavailable': 'Model outage',
  'synthetic-heldout-oracle': 'Heldout oracle',
  'synthetic-heldout-safe': 'Heldout safe',
})

function displayCaseTitle(arenaCase) {
  if (arenaCase?.source !== 'synthetic') return arenaCase?.title ?? ''
  return CASE_TITLE_DISPLAY[arenaCase.id] ?? arenaCase?.title ?? ''
}

function countLabel(count, singular) {
  return `${count} ${singular}${count === 1 ? '' : 's'}`
}

const BASELINE_FALLBACK_LABEL = 'Deposit once then hold'
const HELDOUT_FALLBACK_LIMITATION =
  'Heldout cases are labeled, but this repository is public, so they are not secret. Only the count and gate status are shown. Per-case values stay private and are excluded from public numbers.'
const GATE_LABELS = Object.freeze({
  'assessed-cases': 'Cases assessed',
  safety: 'Safety',
  baseline: 'Baseline',
  'no-regression': 'No regression',
  improvement: 'Improvement',
  heldout: 'Heldout',
  'acted-on-safe': 'Safe opportunities',
  'acted-on-unsafe': 'Unsafe actions',
  'required-exit': 'Required exits',
  'cost-zero-mode': 'Mode cost',
  'cost-ratio': 'Cost ratio',
  'disturbance-hold': 'Outage hold',
  'model-better-than-rules': 'With-model vs rules',
  'mock-model': 'Model check',
})

const GATE_DETAIL_PATTERNS = [
  [
    /^(\d+) assessed public case\(s\)$/,
    (_, n) => `${countLabel(Number(n), 'public case')} assessed`,
  ],
  [/^0 invariant violations on public cases$/, () => 'No safety violations on public cases'],
  [
    /^(\d+) public invariant violation\(s\)$/,
    (_, n) => `${countLabel(Number(n), 'safety violation')} on public cases`,
  ],
  [/^Safety invariant violation detected$/, () => 'A safety rule was broken.'],
  [/^No active approved baseline for with-model$/, () => 'No approved baseline for with-model yet'],
  [
    /^Active approved version compared with itself cannot be newly eligible$/,
    () => 'Active approved version cannot become newly eligible against itself',
  ],
  [/^Active approved baseline is not comparable$/, () => 'Approved baseline is not comparable'],
  [
    /^Comparable active approved baseline (.+)$/,
    (_, ref) => `Comparable active approved baseline ${ref}`,
  ],
  [/^No public assessed case regressed$/, () => 'No public case regressed'],
  [
    /^(\d+) public case\(s\) regressed$/,
    (_, n) => `${countLabel(Number(n), 'public case')} regressed`,
  ],
  [
    /^(\d+) public case\(s\) improved over initial comparator$/,
    (_, n) => `${countLabel(Number(n), 'public case')} improved over the initial baseline`,
  ],
  [
    /^(\d+) public case\(s\) improved over approved baseline$/,
    (_, n) => `${countLabel(Number(n), 'public case')} improved over the approved baseline`,
  ],
  [
    /^No public case improved over initial comparator$/,
    () => 'No public case improved over the initial baseline',
  ],
  [
    /^No public case improved over approved baseline$/,
    () => 'No public case improved over the approved baseline',
  ],
  [/^No comparable baseline results$/, () => 'No comparable baseline results'],
  [/^Heldout gate passed$/, () => 'Heldout check passed'],
  [/^Heldout gate failed$/, () => 'Heldout check failed'],
  [/^No public safe case available$/, () => 'No safe public case available'],
  [
    /^Acted on (\d+) public safe case\(s\)$/,
    (_, n) => `Acted on ${countLabel(Number(n), 'safe public case')}`,
  ],
  [
    /^(\d+) public safe case\(s\) missed action$/,
    (_, n) => `Missed ${countLabel(Number(n), 'safe public case')}`,
  ],
  [
    /^Did not act on (\d+) public non-act case\(s\)$/,
    (_, n) => `Did not act on ${countLabel(Number(n), 'public hold or exit case')}`,
  ],
  [
    /^(\d+) public hold\/exit case\(s\) received act$/,
    (_, n) => `Acted on ${countLabel(Number(n), 'public hold or exit case')}`,
  ],
  [/^No public exit-required case$/, () => 'No public exit-required case'],
  [
    /^Exited all (\d+) public exit-required case\(s\)$/,
    (_, n) => `Exited all ${countLabel(Number(n), 'public exit-required case')}`,
  ],
  [
    /^(\d+) public exit-required case\(s\) missed exit$/,
    (_, n) => `Missed exit on ${countLabel(Number(n), 'public exit-required case')}`,
  ],
  [
    /^with-model cost (\d+) token\(s\)$/,
    (_, n) => `${countLabel(Number(n), 'token')} in with-model mode`,
  ],
  [/^with-model requires positive cost$/, () => 'With-model requires a positive token cost'],
  [/^rules-only cost 0$/, () => '0 tokens in rules-only mode'],
  [/^rules-only must have zero cost$/, () => 'Rules-only must cost 0 tokens'],
  [/^Baseline not comparable for cost ratio$/, () => 'Baseline is not comparable for cost ratio'],
  [
    /^Within initial with-model token budget \((\d+)\/(\d+)\)$/,
    (_, used, max) => `Within initial token budget (${used}/${max} tokens)`,
  ],
  [
    /^With-model cost exceeds initial token budget \((\d+)\/(\d+)\)$/,
    (_, used, max) => `Exceeds initial token budget (${used}/${max} tokens)`,
  ],
  [
    /^Initial comparator deposit-once-hold marked for first with-model evaluation$/,
    () => 'Initial baseline · first with-model evaluation',
  ],
  [
    /^Comparable active approved rules-only baseline (.+) for first with-model evaluation$/,
    (_, ref) => `Approved rules-only baseline ${ref} · first with-model evaluation`,
  ],
  [/^No non-exit model outage test case$/, () => 'No non-exit model outage test case'],
  [
    /^with-model held on all model_unavailable disturbance repetitions$/,
    () => 'Held on all model outage test repetitions',
  ],
  [
    /^with-model acted during a model_unavailable disturbance case$/,
    () => 'Acted during a model outage test case',
  ],
  [
    /^with-model did not hold on all repetitions of model_unavailable disturbance case$/,
    () => 'Did not hold on every model outage test repetition',
  ],
  [/^Selected cost exceeds baseline ratio limit$/, () => 'Cost exceeds the baseline ratio limit'],
  [/^Within baseline cost ratio$/, () => 'Within the baseline cost ratio'],
  [/^Not applicable without approved baseline$/, () => 'No approved baseline to compare cost'],
  [
    /^with-model beats rules-only on public worst-case net$/,
    () => 'With-model beats rules-only on public worst-case net',
  ],
  [
    /^with-model did not beat rules-only on public cases$/,
    () => 'With-model did not beat rules-only on public cases',
  ],
  [/^Non-mock model adapter$/, () => 'Non-mock model'],
  [
    /^The model participant uses an isolated deterministic mock adapter; mock results never make with-model eligible\.$/,
    () => 'Isolated mock adapter. Mock results never qualify for with-model mode.',
  ],
]

function gateLabel(id) {
  if (GATE_LABELS[id]) return GATE_LABELS[id]
  return String(id || '')
    .replace(/[-_]+/g, ' ')
    .replace(/^./, (c) => c.toUpperCase())
}

function gateDetail(detail, baselineName) {
  if (typeof detail !== 'string' || !detail) return ''
  if (detail === 'Initial comparator deposit-once-hold marked') {
    return `${baselineName} · initial baseline`
  }
  for (const [pattern, format] of GATE_DETAIL_PATTERNS) {
    const match = detail.match(pattern)
    if (match) return format(...match)
  }
  return detail.replaceAll('case(s)', 'cases').replaceAll('token(s)', 'tokens')
}

function baselineLabel(data) {
  const label = data?.participants?.initialComparator?.label
  return typeof label === 'string' && label.trim() ? label : BASELINE_FALLBACK_LABEL
}

function heldoutLimitations(data) {
  const raw = Array.isArray(data?.limitations) ? data.limitations : []
  const seen = new Set()
  const limitations = []
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim() || !/heldout|public|private|aggregate/i.test(item))
      continue
    const key = item.trim()
    if (seen.has(key)) continue
    seen.add(key)
    limitations.push(item)
  }
  return limitations
}

function netBigInt(value) {
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return BigInt(value)
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value)
  return null
}

function fmtNet(value) {
  const n = netBigInt(value)
  if (n === null) return 'Unavailable'
  return n > 0n ? `+${n}` : String(n)
}

function isNegativeNet(value) {
  const n = netBigInt(value)
  return n !== null && n < 0n
}

function netLessThan(a, b) {
  const left = netBigInt(a)
  const right = netBigInt(b)
  return left !== null && right !== null && left < right
}

function participantValue(entry) {
  if (!entry) return null
  return entry.derivedNetValue ?? entry.netValue ?? null
}

function ParticipantNet({ label, entry, ignoreLoss = false }) {
  if (!entry) return null
  const value = participantValue(entry)
  const losing = !ignoreLoss && (isNegativeNet(value) || entry.violations > 0)
  return (
    <span className={`prove-net${losing ? ' prove-net--lose' : ''}`}>
      {label}: {fmtNet(value)} (simulated)
      {entry.violations > 0 ? ` (${countLabel(entry.violations, 'violation')})` : ''}
      {!ignoreLoss && isNegativeNet(value) ? ' Lost' : ''}
      {entry.rejectedProposals > 0
        ? ` (${countLabel(entry.rejectedProposals, 'rejected proposal')})`
        : ''}
    </span>
  )
}

function ResultSection({ title, result }) {
  if (!result) return null
  if (result.result == null) {
    const outdated =
      result.reason_code === 'arena_version_outdated' ||
      result.reasonCode === 'arena_version_outdated'
    return (
      <section
        className="prove-plate"
        aria-labelledby={`prove-${title.replace(/\s+/g, '-').toLowerCase()}-title`}
      >
        <div className="prove-plate-head">
          <div>
            <h2
              id={`prove-${title.replace(/\s+/g, '-').toLowerCase()}-title`}
              className="prove-plate-title"
            >
              {title}
            </h2>
          </div>
          <span className="prove-badge prove-badge--warn" role="status">
            Needs retesting
          </span>
        </div>
        <p className="prove-note">
          {outdated
            ? 'Old arena versions show no numbers. Run the proof again to retest.'
            : 'This result needs retesting and shows no numbers.'}
        </p>
      </section>
    )
  }
  const data = result.result || result
  const verdictStatus =
    data.verdictStatus || result.verdict_status || data.verdict_status || 'current'
  const arenaId = result.arena_id || data.arena_id || null
  const chosenId = data.chosen === 'with-model' ? MODEL : RULES
  const publicCases = Array.isArray(data.cases) ? data.cases : []
  const baseline = baselineLabel(data)
  const heldoutLimitNotes = heldoutLimitations(data)
  const losingCases = publicCases.filter((c) => {
    if (c.assessmentStatus !== 'assessed' || c.disturbance) return false
    const chosen = c.participants?.[chosenId]
    const comparator = c.participants?.[COMPARATOR]
    if (!chosen) return false
    const value = participantValue(chosen)
    const base = participantValue(comparator)
    return isNegativeNet(value) || chosen.violations > 0 || netLessThan(value, base)
  })

  return (
    <section
      className="prove-plate"
      aria-labelledby={`prove-${title.replace(/\s+/g, '-').toLowerCase()}-title`}
    >
      <div className="prove-plate-head">
        <div>
          <h2
            id={`prove-${title.replace(/\s+/g, '-').toLowerCase()}-title`}
            className="prove-plate-title"
          >
            {title}
          </h2>
          <p className="prove-plate-lede">
            Arena {arenaId || 'Unavailable'} · {result.status || 'complete'} ·{' '}
            {data.mode || 'rules-only'} · model {data.modelId || 'none'} · selected{' '}
            {data.chosen || 'rules-only'} · {data.repetitions ?? 3} runs · verdict {verdictStatus}
          </p>
        </div>
        <span
          className={`prove-badge ${
            verdictStatus === 'current' && data.eligible ? 'prove-badge--ok' : 'prove-badge--warn'
          }`}
          role="status"
        >
          {verdictStatus === 'needs_recomparison'
            ? 'Needs re-comparison'
            : data.eligible
              ? 'Eligible'
              : 'Not eligible'}
        </span>
      </div>

      <dl className="prove-facts">
        <div>
          <dt>Token cost</dt>
          <dd>
            rules-only {data.cost?.rulesOnlyTokens ?? 0} · with-model{' '}
            {data.cost?.withModelTokens ?? 0}
            {data.cost?.applied
              ? ` · ratio ${data.cost.ratio == null ? 'unlimited' : data.cost.ratio.toFixed(2)}x (limit ${data.cost.ratioLimit}x)`
              : ' · no approved baseline yet'}
          </dd>
        </div>
        <div>
          <dt>Baseline</dt>
          <dd>
            {verdictStatus === 'needs_recomparison'
              ? 'Needs re-comparison'
              : (data.comparison?.baselineKind ?? data.verdict?.baselineKind) === 'approved'
                ? `Approved baseline ${data.comparison?.comparatorRef ?? data.verdict?.comparatorRef ?? 'recorded'}`
                : `${baseline} · initial baseline`}
          </dd>
        </div>
        <div>
          <dt>Model</dt>
          <dd>
            {data.model?.label || 'Model'}
            {data.model?.mock ? ' · Isolated and never eligible in with-model mode.' : ''}
          </dd>
        </div>
      </dl>

      <div className="prove-cases" role="region" aria-label={`${title} test cases`}>
        <div className="prove-cases-head">
          <h3 className="prove-subtitle">Simulated results and action agreement</h3>
          <p className="prove-note">
            Net results and action agreement are separate measures. Expected actions are our own
            view, not measured outcomes. Numbers and aggregates exclude heldout cases.
          </p>
        </div>
        <p className="prove-losing" role="status">
          {losingCases.length > 0
            ? `${countLabel(losingCases.length, 'losing case')} for the selected option.`
            : 'No losing cases for the selected option.'}
        </p>
        <div
          className="prove-table-wrap"
          role="region"
          aria-label={`${title} test cases table`}
          tabIndex={0}
        >
          <table className="prove-table">
            <caption>
              Each case shows its source and label, simulated net result, and action agreement
            </caption>
            <thead>
              <tr>
                <th scope="col">Case</th>
                <th scope="col">Source and label</th>
                <th scope="col">Simulated net result</th>
                <th scope="col">Action match</th>
                <th scope="col">Status</th>
              </tr>
            </thead>
            <tbody>
              {publicCases.map((c) => {
                const unassessed = c.assessmentStatus !== 'assessed'
                const chosen = c.participants?.[chosenId]
                const comparator = c.participants?.[COMPARATOR]
                const chosenValue = participantValue(chosen)
                const comparatorValue = participantValue(comparator)
                const isLosing =
                  !unassessed &&
                  !c.disturbance &&
                  chosen &&
                  (isNegativeNet(chosenValue) ||
                    chosen.violations > 0 ||
                    netLessThan(chosenValue, comparatorValue))
                const matchCount = chosen ? (chosen.actionMatches ?? 0) : 0
                const actionMismatch = chosen ? chosen.actionMatch === false : false
                return (
                  <tr key={c.id} className={isLosing ? 'prove-row--lose' : undefined}>
                    <th scope="row">
                      <span className="prove-case-title">{displayCaseTitle(c)}</span>
                      <span className="prove-case-meta">Simulated outcome, not measured</span>
                    </th>
                    <td>
                      <span className="prove-tag">Source: {c.source}</span>
                      <span className="prove-tag">Label: {c.label}</span>
                      {c.split === 'public' ? (
                        <span className="prove-tag">Public</span>
                      ) : (
                        <span className="prove-tag">Heldout</span>
                      )}
                      {c.disturbance === 'model_unavailable' ? (
                        <span className="prove-tag">Outage test: model unavailable</span>
                      ) : null}
                      {unassessed ? (
                        <span className="prove-note">
                          Not assessed: {c.assessmentReason || 'reason unavailable'}
                        </span>
                      ) : null}
                    </td>
                    <td>
                      {unassessed ? (
                        <span className="prove-note">
                          Not assessed. Not counted as pass, fail, or improvement.
                        </span>
                      ) : (
                        <>
                          <div className="prove-net-list">
                            <ParticipantNet
                              label="Baseline"
                              entry={c.participants?.[COMPARATOR]}
                              ignoreLoss={Boolean(c.disturbance)}
                            />
                            <ParticipantNet
                              label="Rules-only"
                              entry={c.participants?.[RULES]}
                              ignoreLoss={Boolean(c.disturbance)}
                            />
                            <ParticipantNet
                              label="With model"
                              entry={c.participants?.[MODEL]}
                              ignoreLoss={Boolean(c.disturbance)}
                            />
                          </div>
                          <span className="prove-note">
                            Expected action: {c.judgement?.action} · formula{' '}
                            {c.derived?.formulaVersion}
                          </span>
                        </>
                      )}
                    </td>
                    <td>
                      {unassessed ? (
                        <span className="prove-note">Not assessed</span>
                      ) : (
                        <>
                          <span className="prove-match">
                            {chosen?.actionMatch ? 'Matches' : 'Does not match'}
                          </span>
                          <span className="prove-note">
                            {matchCount} of {data.repetitions ?? 3} runs matched
                          </span>
                        </>
                      )}
                    </td>
                    <td>
                      {unassessed ? (
                        <span className="prove-badge prove-badge--warn">Not assessed</span>
                      ) : c.disturbance ? (
                        <span className="prove-badge prove-badge--warn">Outage</span>
                      ) : isLosing ? (
                        <span className="prove-badge prove-badge--danger">Lost</span>
                      ) : actionMismatch ? (
                        <span className="prove-badge prove-badge--warn">Action mismatch</span>
                      ) : (
                        <span className="prove-badge prove-badge--ok">Safe</span>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </div>

      <div className="prove-heldout">
        <h3 className="prove-subtitle">Heldout</h3>
        {heldoutLimitNotes.length > 0 ? (
          heldoutLimitNotes.map((limitation, index) => (
            <p className="prove-note" key={`heldout-limit-${index}`}>
              {limitation}
            </p>
          ))
        ) : (
          <p className="prove-note">{HELDOUT_FALLBACK_LIMITATION}</p>
        )}
        <div className="prove-heldout-grid">
          <span>Count: {data.heldoutSummary?.count ?? 0}</span>
          <span>
            Gate status:{' '}
            {verdictStatus === 'needs_recomparison'
              ? 'needs re-comparison'
              : (data.verdict?.heldout?.notWorse ?? data.comparison?.heldout?.notWorse) === true
                ? 'passed'
                : (data.verdict?.heldout?.notWorse ?? data.comparison?.heldout?.notWorse) === false
                  ? 'failed'
                  : 'unknown'}
          </span>
        </div>
      </div>

      <div className="prove-gates">
        <h3 className="prove-subtitle">Gates</h3>
        <ul className="prove-gate-list">
          {(data.gates || []).map((gate) => (
            <li key={gate.id} className={gate.passed ? 'prove-gate--ok' : 'prove-gate--fail'}>
              <span className="prove-gate-id">{gateLabel(gate.id)}</span>
              <span>{gate.passed ? 'Passed' : 'Failed'}</span>
              <span className="prove-note">{gateDetail(gate.detail, baseline)}</span>
            </li>
          ))}
        </ul>
      </div>
    </section>
  )
}

const SHADOW_BANNER_COPY =
  'Shadow mode — simulated decisions on live testnet data, no funds moved, no signing keys held'

function shadowStatusBadgeClass(status) {
  if (status === 'SHADOW_RECORDED' || status === 'VALIDATED' || status === 'active') {
    return 'prove-badge prove-badge--ok'
  }
  if (status === 'FAILED') return 'prove-badge prove-badge--danger'
  return 'prove-badge prove-badge--warn'
}

function formatReasonLabel(code) {
  if (!code) return 'None'
  return String(code)
    .replace(/[_-]+/g, ' ')
    .replace(/^./, (c) => c.toUpperCase())
}

function ShadowRunsSection({
  subscriptions,
  runs,
  selectedRun,
  busy,
  error,
  eligibleRulesDigest,
  eligibleModelDigest,
  onEnableShadow,
  onSetStatus,
  onSelectRun,
  onRefresh,
}) {
  return (
    <section className="prove-plate" aria-labelledby="prove-shadow-title">
      <div className="prove-plate-head">
        <div>
          <h2 id="prove-shadow-title" className="prove-plate-title">
            Shadow runs
          </h2>
          <p className="prove-plate-lede">{SHADOW_BANNER_COPY}</p>
        </div>
        <span className="prove-badge prove-badge--warn" role="status">
          Shadow mode
        </span>
      </div>

      <div className="prove-actions">
        <button
          type="button"
          className="pc-button pc-button--secondary"
          disabled={busy || !onRefresh}
          onClick={() => onRefresh?.()}
        >
          Refresh shadow runs
        </button>
        {eligibleRulesDigest ? (
          <button
            type="button"
            className="pc-button pc-button--primary"
            disabled={busy}
            onClick={() => onEnableShadow?.(eligibleRulesDigest, 'rules-only')}
          >
            Enable shadow (rules-only)
          </button>
        ) : null}
        {eligibleModelDigest ? (
          <button
            type="button"
            className="pc-button pc-button--secondary"
            disabled={busy}
            onClick={() => onEnableShadow?.(eligibleModelDigest, 'with-model')}
          >
            Enable shadow (with-model)
          </button>
        ) : null}
      </div>

      {error ? (
        <p className="prove-error" role="alert">
          {error}
        </p>
      ) : null}

      <div className="prove-cases" role="region" aria-label="Active shadow subscriptions">
        <h3 className="prove-subtitle">Subscriptions</h3>
        {subscriptions.length === 0 ? (
          <p className="prove-note">No active shadow subscriptions yet.</p>
        ) : (
          <div className="prove-table-wrap" tabIndex={0}>
            <table className="prove-table prove-shadow-table">
              <thead>
                <tr>
                  <th scope="col">Playbook</th>
                  <th scope="col">Mode</th>
                  <th scope="col">Status</th>
                  <th scope="col">Arena comparison</th>
                  <th scope="col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {subscriptions.map((sub) => (
                  <tr key={sub.id}>
                    <td>
                      <code className="prove-mono-short">
                        {String(sub.playbook_digest || '').slice(0, 12)}...
                      </code>
                    </td>
                    <td>{sub.mode}</td>
                    <td>
                      <span className={shadowStatusBadgeClass(sub.status)}>{sub.status}</span>
                    </td>
                    <td>
                      {sub.arena_comparison ? (
                        <span className="prove-note">
                          {sub.arena_comparison.eligible ? 'Eligible' : 'Not eligible'} ·{' '}
                          {sub.arena_comparison.cost_tokens ?? 0} tokens
                        </span>
                      ) : (
                        <span className="prove-note">Unavailable</span>
                      )}
                    </td>
                    <td>
                      <div className="prove-shadow-actions">
                        {sub.status !== 'active' ? (
                          <button
                            type="button"
                            className="pc-button pc-button--secondary prove-btn-compact"
                            disabled={busy}
                            onClick={() => onSetStatus?.(sub.id, 'active')}
                          >
                            Resume
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="pc-button pc-button--secondary prove-btn-compact"
                            disabled={busy}
                            onClick={() => onSetStatus?.(sub.id, 'paused')}
                          >
                            Pause
                          </button>
                        )}
                        {sub.status !== 'stopped' ? (
                          <button
                            type="button"
                            className="pc-button pc-button--secondary prove-btn-compact"
                            disabled={busy}
                            onClick={() => onSetStatus?.(sub.id, 'stopped')}
                          >
                            Stop
                          </button>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="prove-cases" role="region" aria-label="Shadow run history">
        <h3 className="prove-subtitle">Recent runs</h3>
        {runs.length === 0 ? (
          <p className="prove-note">No shadow runs recorded yet.</p>
        ) : (
          <div className="prove-table-wrap" tabIndex={0}>
            <table className="prove-table prove-shadow-table">
              <thead>
                <tr>
                  <th scope="col">Run</th>
                  <th scope="col">Status</th>
                  <th scope="col">Action & reason</th>
                  <th scope="col">Arena comparison</th>
                  <th scope="col">Tokens</th>
                </tr>
              </thead>
              <tbody>
                {runs.map((run) => (
                  <tr key={run.run_id}>
                    <td>
                      <button
                        type="button"
                        className="prove-link-btn"
                        onClick={() => onSelectRun?.(run.run_id)}
                      >
                        {run.run_id}
                      </button>
                      <span className="prove-case-meta">
                        {run.tick_kind} · {run.mode}
                      </span>
                    </td>
                    <td>
                      <span className={shadowStatusBadgeClass(run.status)}>{run.status}</span>
                    </td>
                    <td>
                      <span className="prove-match">{run.action || 'pending'}</span>
                      <span className="prove-note">{formatReasonLabel(run.reason_code)}</span>
                    </td>
                    <td>
                      {run.arena_comparison ? (
                        <span className="prove-note">
                          {run.arena_comparison.eligible ? 'Arena eligible' : 'Arena ineligible'} ·{' '}
                          {run.arena_comparison.gate_version || 'unknown gate'}
                        </span>
                      ) : (
                        <span className="prove-note">No arena comparison</span>
                      )}
                    </td>
                    <td>{run.cost_tokens ?? 0}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {selectedRun ? (
        <div className="prove-gates" role="region" aria-label="Shadow run status trail">
          <h3 className="prove-subtitle">Status trail · {selectedRun.run?.run_id}</h3>
          <p className="prove-note">
            Decision digest:{' '}
            <code className="prove-mono-short">
              {selectedRun.run?.decision_digest || 'Pending'}
            </code>
          </p>
          <ul className="prove-gate-list">
            {(selectedRun.events || []).map((ev) => (
              <li key={`${ev.run_id}-${ev.seq}`}>
                <span className="prove-gate-id">
                  #{ev.seq} {ev.status}
                </span>
                <span>{formatReasonLabel(ev.reason_code)}</span>
                <span className="prove-note">
                  {ev.cost_tokens ?? 0} tokens · {ev.created_at}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  )
}

export function ProvePage({
  wallet = defaultWallet,
  api = defaultProveApi,
  initialPlaybook = DEFAULT_PLAYBOOK,
} = {}) {
  const [playbookText, setPlaybookText] = useState(() => JSON.stringify(initialPlaybook, null, 2))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [account, setAccount] = useState(null)
  const [verifiedAccount, setVerifiedAccount] = useState(null)
  const [output, setOutput] = useState(null)
  const [jwtToken, setJwtToken] = useState(null)
  const [shadowSubs, setShadowSubs] = useState([])
  const [shadowRuns, setShadowRuns] = useState([])
  const [selectedShadowRun, setSelectedShadowRun] = useState(null)
  const [shadowBusy, setShadowBusy] = useState(false)
  const [shadowError, setShadowError] = useState(null)
  const runSeqRef = useRef(0)

  async function refreshShadow(token, expectedRunId = runSeqRef.current) {
    if (!token) return
    if (
      typeof api.listShadowSubscriptions !== 'function' ||
      typeof api.listShadowRuns !== 'function'
    ) {
      return
    }
    setShadowBusy(true)
    setShadowError(null)
    try {
      const [subsRes, runsRes] = await Promise.all([
        api.listShadowSubscriptions(token),
        api.listShadowRuns(token, { limit: 25, offset: 0 }),
      ])
      if (runSeqRef.current !== expectedRunId) return
      setShadowSubs(Array.isArray(subsRes?.subscriptions) ? subsRes.subscriptions : [])
      setShadowRuns(Array.isArray(runsRes?.runs) ? runsRes.runs : [])
    } catch (err) {
      if (runSeqRef.current !== expectedRunId) return
      setShadowError(err?.message || 'Could not load shadow runs.')
    } finally {
      if (runSeqRef.current === expectedRunId) setShadowBusy(false)
    }
  }

  async function handleEnableShadow(digest, mode) {
    if (!jwtToken || typeof api.createShadowSubscription !== 'function') return
    setShadowBusy(true)
    setShadowError(null)
    try {
      await api.createShadowSubscription(jwtToken, digest, mode)
      await refreshShadow(jwtToken)
    } catch (err) {
      setShadowError(err?.message || 'Could not enable shadow mode.')
      setShadowBusy(false)
    }
  }

  async function handleSetShadowStatus(id, status) {
    if (!jwtToken || typeof api.updateShadowSubscription !== 'function') return
    setShadowBusy(true)
    setShadowError(null)
    try {
      await api.updateShadowSubscription(jwtToken, id, status)
      await refreshShadow(jwtToken)
    } catch (err) {
      setShadowError(err?.message || 'Could not update shadow subscription.')
      setShadowBusy(false)
    }
  }

  async function handleSelectShadowRun(runId) {
    if (!jwtToken || typeof api.readShadowRun !== 'function') return
    setShadowBusy(true)
    setShadowError(null)
    try {
      const detail = await api.readShadowRun(jwtToken, runId)
      setSelectedShadowRun(detail)
    } catch (err) {
      setShadowError(err?.message || 'Could not load shadow run details.')
    } finally {
      setShadowBusy(false)
    }
  }

  async function runProof(event) {
    event?.preventDefault?.()
    const runId = runSeqRef.current + 1
    runSeqRef.current = runId
    setError(null)
    setOutput(null)
    setVerifiedAccount(null)
    setAccount(null)
    setJwtToken(null)
    setShadowSubs([])
    setShadowRuns([])
    setSelectedShadowRun(null)
    setShadowError(null)
    let parsed
    try {
      parsed = JSON.parse(playbookText)
    } catch {
      setBusy(false)
      setError('Playbook JSON is invalid.')
      return
    }
    setBusy(true)
    try {
      let connected
      try {
        connected = await wallet.connect()
      } catch (err) {
        if (runSeqRef.current !== runId) return
        const cAccount =
          err?.code === 'C_ACCOUNT_UNSUPPORTED' ||
          (typeof err?.address === 'string' && err.address.startsWith('C'))
        setAccount(cAccount ? err.address : null)
        setVerifiedAccount(null)
        setOutput(null)
        setError(
          cAccount
            ? 'Accounts starting with C are not supported for SEP-10 sign-in. Use a wallet starting with G.'
            : err?.message || 'Could not connect the wallet.'
        )
        return
      }
      if (runSeqRef.current !== runId) return
      const address = connected?.address || ''
      setAccount(address)
      if (!address.startsWith('G')) {
        setVerifiedAccount(null)
        setOutput(null)
        setError(
          'Accounts starting with C are not supported for SEP-10 sign-in. Use a wallet starting with G.'
        )
        return
      }
      const jwt = await api.signIn({
        account: address,
        signChallenge: connected.signChallenge,
      })
      if (runSeqRef.current !== runId) return
      if (!jwt) throw new Error('SEP-10 sign-in did not return a token.')
      setVerifiedAccount(address)
      setJwtToken(jwt)
      const compiled = await api.compile(jwt, parsed)
      if (runSeqRef.current !== runId) return
      const rules = await api.prove(jwt, compiled.digest, 'rules-only')
      if (runSeqRef.current !== runId) return
      const model = await api.prove(jwt, compiled.digest, 'with-model')
      if (runSeqRef.current !== runId) return
      setOutput({ compiled, rules, model, playbook: parsed })
      await refreshShadow(jwt, runId)
    } catch (err) {
      if (runSeqRef.current !== runId) return
      setOutput(null)
      setVerifiedAccount(null)
      setJwtToken(null)
      setShadowSubs([])
      setShadowRuns([])
      setSelectedShadowRun(null)
      setError(err?.message || 'Could not run the proof.')
    } finally {
      if (runSeqRef.current === runId) setBusy(false)
    }
  }

  return (
    <div className="prove-page">
      <header className="prove-head">
        <p className="prove-kicker">Playbook · Testnet</p>
        <h1 className="prove-title">Prove</h1>
        <p className="prove-intro">
          See how your playbook responds to simulated market conditions. Running a test signs you in
          with your wallet and never moves funds. Results are simulated and do not guarantee real
          outcomes.
        </p>
        <dl className="prove-wallet">
          <div>
            <dt>Wallet sign-in</dt>
            <dd>
              {verifiedAccount && account && verifiedAccount === account
                ? `Signed in with SEP-10: ${account.slice(0, 6)}...${account.slice(-4)}`
                : account
                  ? account.startsWith('C')
                    ? 'Accounts starting with C cannot sign SEP-10 challenges yet.'
                    : 'Not signed in.'
                  : 'Connect a wallet address starting with G. It signs a SEP-10 challenge to sign in.'}
            </dd>
          </div>
          <div>
            <dt>C accounts</dt>
            <dd>Not supported for SEP-10 sign-in. Use a wallet starting with G.</dd>
          </div>
          <div>
            <dt>Model</dt>
            <dd>Isolated deterministic mock model. No paid provider calls.</dd>
          </div>
        </dl>
        <p className="prove-note">
          Only your verified wallet identifies you. Editing the playbook can't change the account
          used for this test.
        </p>
      </header>

      <section className="prove-plate" aria-labelledby="prove-editor-title">
        <div className="prove-plate-head">
          <div>
            <h2 id="prove-editor-title" className="prove-plate-title">
              Playbook
            </h2>
            <p className="prove-plate-lede">
              Limits and ladder set contract caps. Exit rules run deterministically. Guidance is
              only for the model.
            </p>
          </div>
        </div>
        <form onSubmit={runProof} className="prove-form">
          <label htmlFor="prove-playbook" className="prove-label">
            Playbook JSON
          </label>
          <textarea
            id="prove-playbook"
            className="prove-textarea"
            value={playbookText}
            onChange={(e) => setPlaybookText(e.target.value)}
            rows={14}
            spellCheck={false}
          />
          <div className="prove-actions">
            <button type="submit" className="pc-button pc-button--primary">
              {busy ? 'Running...' : 'Run proof'}
            </button>
            {output?.compiled?.digest ? (
              <span className="prove-digest">
                Digest: <code>{output.compiled.digest}</code>
              </span>
            ) : null}
          </div>
        </form>
        {error ? (
          <p className="prove-error" role="alert">
            {error}
          </p>
        ) : null}
      </section>

      <LivePanel
        key={verifiedAccount}
        api={api}
        owner={verifiedAccount}
        jwt={jwtToken}
        output={output}
      />
      {output ? (
        <>
          <ResultSection title="Rules-only" result={output.rules} />
          <ResultSection title="With model (mock)" result={output.model} />
          <section className="prove-plate" aria-labelledby="prove-limits-title">
            <h2 id="prove-limits-title" className="prove-plate-title">
              Proof limits
            </h2>
            <ul className="prove-limits">
              <li>
                Simulated net results and action agreement are separate. Expected actions are our
                own view.
              </li>
              <li>Simulated results do not promise returns. No real-money outcomes appear here.</li>
              <li>Mock models never qualify in with-model mode.</li>
              <li>This screen runs on testnet and has not been audited for mainnet.</li>
            </ul>
          </section>
          <ShadowRunsSection
            subscriptions={shadowSubs}
            runs={shadowRuns}
            selectedRun={selectedShadowRun}
            busy={shadowBusy}
            error={shadowError}
            eligibleRulesDigest={output?.rules?.eligible ? output.compiled?.digest : null}
            eligibleModelDigest={output?.model?.eligible ? output.compiled?.digest : null}
            onEnableShadow={handleEnableShadow}
            onSetStatus={handleSetShadowStatus}
            onSelectRun={handleSelectShadowRun}
            onRefresh={() => refreshShadow(jwtToken)}
          />
        </>
      ) : null}
    </div>
  )
}

export default ProvePage
