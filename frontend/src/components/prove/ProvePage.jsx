// /prove — the "Prove" screen. Compiles a draft playbook, proves it in the
// arena for rules-only and with-model modes, and shows losing cases, provenance
// labels, heldout summary, net simulation separate from action agreement, and
// wallet boundaries. Copy makes no return promise.
import { useRef, useState } from 'react'
import { DEFAULT_PLAYBOOK } from '../../strategy/playbookDefaults.js'
import { connectWallet } from '../../developers/walletSign.js'
import { defaultProveApi } from './proveClient.js'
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
  'synthetic-model-unavailable': 'Model unavailable',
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
      {label}: {fmtNet(value)} (derived)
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
            ? 'Old arena versions show no numbers. Run proof again to retest.'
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
            Arena {arenaId || 'Unavailable'} · status {result.status || 'complete'} · mode{' '}
            {data.mode || 'rules-only'} · model {data.modelId || 'none'} · chosen:{' '}
            {data.chosen || 'rules-only'} · repetitions {data.repetitions ?? 3}x · verdict{' '}
            {verdictStatus}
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
          <dt>Comparator</dt>
          <dd>
            {verdictStatus === 'needs_recomparison'
              ? 'Needs re-comparison'
              : (data.comparison?.baselineKind ?? data.verdict?.baselineKind) === 'approved'
                ? `Active approved ${data.comparison?.comparatorRef ?? data.verdict?.comparatorRef ?? 'recorded'}`
                : `${data.participants?.initialComparator?.label || 'Deposit once then hold'} (marked initial comparator)`}
          </dd>
        </div>
        <div>
          <dt>Model</dt>
          <dd>
            {data.model?.label || 'Mock model'} {data.model?.mock ? '(mock, isolated)' : ''} · mock
            models are never eligible in with-model mode
          </dd>
        </div>
      </dl>

      <div className="prove-cases" role="region" aria-label={`${title} test cases`}>
        <div className="prove-cases-head">
          <h3 className="prove-subtitle">Simulated net results and action agreement</h3>
          <p className="prove-note">
            Two separate measures: simulated net results (numbers) and action agreement (our
            judgement). Not a promise of returns. Numbers and aggregates shown exclude heldout
            cases.
          </p>
        </div>
        <p className="prove-losing" role="status">
          {losingCases.length > 0
            ? `${countLabel(losingCases.length, 'losing case')} for the selected participant.`
            : 'No losing cases for the selected participant.'}
        </p>
        <div className="prove-table-wrap">
          <table className="prove-table">
            <caption>
              Sourced and labeled cases, simulated net results, separate action agreement
            </caption>
            <thead>
              <tr>
                <th scope="col">Case</th>
                <th scope="col">Source and label</th>
                <th scope="col">Simulated net result</th>
                <th scope="col">Action agreement (our judgement)</th>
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
                      <span className="prove-case-meta">Derived, not a measured result</span>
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
                        <span className="prove-tag">Disturbance case: model unavailable</span>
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
                          Not assessed; not counted as pass, fail, or improvement.
                        </span>
                      ) : (
                        <>
                          <div className="prove-net-list">
                            <ParticipantNet
                              label="Comparator"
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
                            Judgement: {c.judgement?.action} · derived formula{' '}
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
                            {matchCount} of {data.repetitions ?? 3} repetitions match
                          </span>
                        </>
                      )}
                    </td>
                    <td>
                      {unassessed ? (
                        <span className="prove-badge prove-badge--warn">Not assessed</span>
                      ) : c.disturbance ? (
                        <span className="prove-badge prove-badge--warn">Disturbance</span>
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
        <h3 className="prove-subtitle">
          Heldout: summary only ({countLabel(data.heldoutSummary?.count ?? 0, 'case')})
        </h3>
        <p className="prove-note">
          Label: {data.heldoutSummary?.label || 'heldout'}. The API returns only the case count and
          gate status; worst per-case heldout values stay private. Numbers shown exclude heldout
          cases.
        </p>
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
        {data.limitations?.find?.((l) => /heldout|public/i.test(l)) ? (
          <p className="prove-note">{data.limitations.find((l) => /heldout|public/i.test(l))}</p>
        ) : (
          <p className="prove-note">
            This repository is public: heldout cases are labeled, not secret.
          </p>
        )}
      </div>

      <div className="prove-gates">
        <h3 className="prove-subtitle">Gates</h3>
        <ul className="prove-gate-list">
          {(data.gates || []).map((gate) => (
            <li key={gate.id} className={gate.passed ? 'prove-gate--ok' : 'prove-gate--fail'}>
              <span className="prove-gate-id">{gate.id}</span>
              <span>{gate.passed ? 'Passed' : 'Failed'}</span>
              <span className="prove-note">{gate.detail}</span>
            </li>
          ))}
        </ul>
      </div>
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
  const runSeqRef = useRef(0)

  async function runProof(event) {
    event?.preventDefault?.()
    const runId = runSeqRef.current + 1
    runSeqRef.current = runId
    setError(null)
    setOutput(null)
    setVerifiedAccount(null)
    setAccount(null)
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
            ? 'VF Wallet (C account) is not supported for SEP-10. Use a classic G wallet to prove a playbook.'
            : err?.message || 'Failed to connect wallet.'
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
          'VF Wallet (C account) is not supported for SEP-10. Use a classic G wallet to prove a playbook.'
        )
        return
      }
      const jwt = await api.signIn({
        account: address,
        signChallenge: connected.signChallenge,
      })
      if (runSeqRef.current !== runId) return
      if (!jwt) throw new Error('SEP-10 authentication returned no token.')
      setVerifiedAccount(address)
      const compiled = await api.compile(jwt, parsed)
      if (runSeqRef.current !== runId) return
      const rules = await api.prove(jwt, compiled.digest, 'rules-only')
      if (runSeqRef.current !== runId) return
      const model = await api.prove(jwt, compiled.digest, 'with-model')
      if (runSeqRef.current !== runId) return
      setOutput({ compiled, rules, model })
    } catch (err) {
      if (runSeqRef.current !== runId) return
      setOutput(null)
      setVerifiedAccount(null)
      setError(err?.message || 'Failed to run proof.')
    } finally {
      if (runSeqRef.current === runId) setBusy(false)
    }
  }

  return (
    <div className="prove-page">
      <header className="prove-head">
        <p className="prove-kicker">Playbook · stage 1</p>
        <h1 className="prove-title">Prove</h1>
        <p className="prove-intro">
          Test the playbook on sourced, labeled cases before asking for a signature. These results
          are simulated, not a promise of returns.
        </p>
        <dl className="prove-wallet">
          <div>
            <dt>Wallet boundary</dt>
            <dd>
              {verifiedAccount && account && verifiedAccount === account
                ? `Verified via SEP-10: ${account.slice(0, 6)}...${account.slice(-4)}`
                : account
                  ? account.startsWith('C')
                    ? 'VF Wallet (C account) is not supported for SEP-10; not verified.'
                    : 'Not verified via SEP-10.'
                  : 'Not connected. A connected G wallet will sign the SEP-10 challenge.'}
            </dd>
          </div>
          <div>
            <dt>VF Wallet (C account)</dt>
            <dd>Not supported for SEP-10. The address is never read from the request body.</dd>
          </div>
          <div>
            <dt>Model</dt>
            <dd>Isolated deterministic mock model; no paid provider calls.</dd>
          </div>
        </dl>
      </header>

      <section className="prove-plate" aria-labelledby="prove-editor-title">
        <div className="prove-plate-head">
          <div>
            <h2 id="prove-editor-title" className="prove-plate-title">
              Playbook
            </h2>
            <p className="prove-plate-lede">
              Limits and ladder for the contract; deterministic exit rules; guidance for the model
              only.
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
                Simulated net results are separate from action agreement; expected actions are our
                own judgement.
              </li>
              <li>Not a promise of returns. No real-money results appear on this screen.</li>
              <li>Mock models never make with-model mode eligible.</li>
              <li>
                Heldout cases are labeled, but this repository is public, so they are not secret.
              </li>
              <li>This screen runs on testnet and has not been audited for mainnet.</li>
            </ul>
          </section>
        </>
      ) : null}
    </div>
  )
}

export default ProvePage
