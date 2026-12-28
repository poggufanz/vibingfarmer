// /prove — the "Buktikan" screen. Compiles a draft playbook, proves it in the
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
      {entry.violations > 0 ? ` (${entry.violations} pelanggaran)` : ''}
      {!ignoreLoss && isNegativeNet(value) ? ' Kalah' : ''}
      {entry.rejectedProposals > 0 ? ` (${entry.rejectedProposals} usulan ditolak)` : ''}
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
            Perlu diuji ulang
          </span>
        </div>
        <p className="prove-note">
          {outdated
            ? 'Versi arena lama tidak menampilkan angka. Jalankan Bukti ulang untuk menguji ulang.'
            : 'Hasil ini perlu diuji ulang dan tidak menampilkan angka.'}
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
            {data.mode || 'rules-only'} · model {data.modelId || 'none'} · dipilih:{' '}
            {data.chosen || 'rules-only'} · ulangan {data.repetitions ?? 3}x · verdict{' '}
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
            ? 'Perlu dibandingkan ulang'
            : data.eligible
              ? 'Layak'
              : 'Belum layak'}
        </span>
      </div>

      <dl className="prove-facts">
        <div>
          <dt>Biaya token</dt>
          <dd>
            rules-only {data.cost?.rulesOnlyTokens ?? 0} · with-model{' '}
            {data.cost?.withModelTokens ?? 0}
            {data.cost?.applied
              ? ` · rasio ${data.cost.ratio == null ? 'tak terbatas' : data.cost.ratio.toFixed(2)}x (batas ${data.cost.ratioLimit}x)`
              : ' · pembanding approved belum ada'}
          </dd>
        </div>
        <div>
          <dt>Pembanding</dt>
          <dd>
            {verdictStatus === 'needs_recomparison'
              ? 'Perlu dibandingkan ulang'
              : (data.comparison?.baselineKind ?? data.verdict?.baselineKind) === 'approved'
                ? `Approved aktif ${data.comparison?.comparatorRef ?? data.verdict?.comparatorRef ?? 'tercatat'}`
                : `${data.participants?.initialComparator?.label || 'Deposit once then hold'} (ditandai pembanding awal)`}
          </dd>
        </div>
        <div>
          <dt>Model</dt>
          <dd>
            {data.model?.label || 'Mock model'} {data.model?.mock ? '(tiruan, terisolasi)' : ''} ·
            model tiruan tidak pernah membuat with-model layak
          </dd>
        </div>
      </dl>

      <div className="prove-cases" role="region" aria-label={`${title} kasus uji`}>
        <div className="prove-cases-head">
          <h3 className="prove-subtitle">Hasil bersih simulasi dan kecocokan aksi</h3>
          <p className="prove-note">
            Dua ukuran terpisah: hasil bersih simulasi (angka) dan kecocokan aksi (penilaian kita
            sendiri). Bukan janji imbal hasil. Angka dan agregat yang tampil tidak mencakup kasus
            heldout.
          </p>
        </div>
        <p className="prove-losing" role="status">
          {losingCases.length > 0
            ? `${losingCases.length} kasus kalah pada peserta terpilih.`
            : 'Tidak ada kasus kalah pada peserta terpilih.'}
        </p>
        <div className="prove-table-wrap">
          <table className="prove-table">
            <caption>
              Kasus bersumber dan berlabel, hasil bersih simulasi, kecocokan aksi terpisah
            </caption>
            <thead>
              <tr>
                <th scope="col">Kasus</th>
                <th scope="col">Sumber dan label</th>
                <th scope="col">Hasil bersih simulasi</th>
                <th scope="col">Kecocokan aksi (penilaian kita)</th>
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
                      <span className="prove-case-title">{c.title}</span>
                      <span className="prove-case-meta">Derived, bukan hasil terukur</span>
                    </th>
                    <td>
                      <span className="prove-tag">Sumber: {c.source}</span>
                      <span className="prove-tag">Label: {c.label}</span>
                      {c.split === 'public' ? (
                        <span className="prove-tag">Publik</span>
                      ) : (
                        <span className="prove-tag">Heldout</span>
                      )}
                      {c.disturbance === 'model_unavailable' ? (
                        <span className="prove-tag">Kasus gangguan: model tidak tersedia</span>
                      ) : null}
                      {unassessed ? (
                        <span className="prove-note">
                          Tidak dinilai: {c.assessmentReason || 'alasan tidak tersedia'}
                        </span>
                      ) : null}
                    </td>
                    <td>
                      {unassessed ? (
                        <span className="prove-note">
                          Tidak dinilai, tidak dihitung lulus/gagal/membaik.
                        </span>
                      ) : (
                        <>
                          <div className="prove-net-list">
                            <ParticipantNet
                              label="Pembanding"
                              entry={c.participants?.[COMPARATOR]}
                              ignoreLoss={Boolean(c.disturbance)}
                            />
                            <ParticipantNet
                              label="Rules-only"
                              entry={c.participants?.[RULES]}
                              ignoreLoss={Boolean(c.disturbance)}
                            />
                            <ParticipantNet
                              label="Dengan model"
                              entry={c.participants?.[MODEL]}
                              ignoreLoss={Boolean(c.disturbance)}
                            />
                          </div>
                          <span className="prove-note">
                            Judgement (penilaian kita): {c.judgement?.action} · derived formula{' '}
                            {c.derived?.formulaVersion}
                          </span>
                        </>
                      )}
                    </td>
                    <td>
                      {unassessed ? (
                        <span className="prove-note">Tidak dinilai</span>
                      ) : (
                        <>
                          <span className="prove-match">
                            {chosen?.actionMatch ? 'Cocok' : 'Tidak cocok'}
                          </span>
                          <span className="prove-note">
                            {matchCount} dari {data.repetitions ?? 3} ulangan cocok
                          </span>
                        </>
                      )}
                    </td>
                    <td>
                      {unassessed ? (
                        <span className="prove-badge prove-badge--warn">Tidak dinilai</span>
                      ) : c.disturbance ? (
                        <span className="prove-badge prove-badge--warn">Gangguan</span>
                      ) : isLosing ? (
                        <span className="prove-badge prove-badge--danger">Kalah</span>
                      ) : actionMismatch ? (
                        <span className="prove-badge prove-badge--warn">Aksi tidak cocok</span>
                      ) : (
                        <span className="prove-badge prove-badge--ok">Aman</span>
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
          Heldout: ringkasan saja ({data.heldoutSummary?.count ?? 0} kasus)
        </h3>
        <p className="prove-note">
          Label: {data.heldoutSummary?.label || 'heldout'}. API hanya mengembalikan jumlah kasus dan
          status gerbang; nilai terburuk per kasus heldout disimpan privat. Angka yang tampil tidak
          mencakup kasus heldout.
        </p>
        <div className="prove-heldout-grid">
          <span>Jumlah: {data.heldoutSummary?.count ?? 0}</span>
          <span>
            Status gerbang:{' '}
            {verdictStatus === 'needs_recomparison'
              ? 'perlu dibandingkan ulang'
              : (data.verdict?.heldout?.notWorse ?? data.comparison?.heldout?.notWorse) === true
                ? 'lulus'
                : (data.verdict?.heldout?.notWorse ?? data.comparison?.heldout?.notWorse) === false
                  ? 'gagal'
                  : 'tidak diketahui'}
          </span>
        </div>
        {data.limitations?.find?.((l) => /heldout|public/i.test(l)) ? (
          <p className="prove-note">{data.limitations.find((l) => /heldout|public/i.test(l))}</p>
        ) : (
          <p className="prove-note">
            Repositori ini publik: kasus heldout berlabel, bukan rahasia.
          </p>
        )}
      </div>

      <div className="prove-gates">
        <h3 className="prove-subtitle">Gerbang</h3>
        <ul className="prove-gate-list">
          {(data.gates || []).map((gate) => (
            <li key={gate.id} className={gate.passed ? 'prove-gate--ok' : 'prove-gate--fail'}>
              <span className="prove-gate-id">{gate.id}</span>
              <span>{gate.passed ? 'Lulus' : 'Gagal'}</span>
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
      setError('Playbook JSON tidak valid.')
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
            ? 'VF Wallet (akun C) belum didukung untuk SEP-10. Gunakan dompet klasik G untuk membuktikan playbook.'
            : err?.message || 'Gagal menghubungkan wallet.'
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
          'VF Wallet (akun C) belum didukung untuk SEP-10. Gunakan dompet klasik G untuk membuktikan playbook.'
        )
        return
      }
      const jwt = await api.signIn({
        account: address,
        signChallenge: connected.signChallenge,
      })
      if (runSeqRef.current !== runId) return
      if (!jwt) throw new Error('Autentikasi SEP-10 tidak menghasilkan token.')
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
      setError(err?.message || 'Gagal menjalankan bukti.')
    } finally {
      if (runSeqRef.current === runId) setBusy(false)
    }
  }

  return (
    <div className="prove-page">
      <header className="prove-head">
        <p className="prove-kicker">Playbook · tahap 1</p>
        <h1 className="prove-title">Buktikan</h1>
        <p className="prove-intro">
          Uji playbook pada kasus bersumber dan berlabel sebelum meminta tanda tangan. Hasil ini
          simulasi, bukan janji imbal hasil.
        </p>
        <dl className="prove-wallet">
          <div>
            <dt>Batas wallet</dt>
            <dd>
              {verifiedAccount && account && verifiedAccount === account
                ? `Terverifikasi lewat SEP-10: ${account.slice(0, 6)}...${account.slice(-4)}`
                : account
                  ? account.startsWith('C')
                    ? 'VF Wallet (akun C) belum didukung SEP-10; belum terverifikasi.'
                    : 'Belum terverifikasi SEP-10.'
                  : 'Belum terhubung. Dompet G yang terhubung akan menandatangani tantangan SEP-10.'}
            </dd>
          </div>
          <div>
            <dt>VF Wallet (akun C)</dt>
            <dd>Belum didukung untuk SEP-10. Alamat tidak pernah diambil dari body permintaan.</dd>
          </div>
          <div>
            <dt>Model</dt>
            <dd>
              Model tiruan deterministik dan terisolasi; tidak ada panggilan provider berbayar.
            </dd>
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
              Batas dan tangga untuk kontrak, aturan keluar deterministik, hanya guidance untuk
              model.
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
              {busy ? 'Menjalankan...' : 'Jalankan Bukti'}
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
          <ResultSection title="Dengan model (tiruan)" result={output.model} />
          <section className="prove-plate" aria-labelledby="prove-limits-title">
            <h2 id="prove-limits-title" className="prove-plate-title">
              Batas bukti
            </h2>
            <ul className="prove-limits">
              <li>
                Hasil bersih simulasi terpisah dari kecocokan aksi; aksi diharapkan adalah penilaian
                kita sendiri.
              </li>
              <li>Bukan janji imbal hasil. Tidak ada hasil nyata uang di layar ini.</li>
              <li>Model tiruan tidak pernah membuat mode with-model layak.</li>
              <li>Kasus heldout berlabel, tetapi repositori ini publik sehingga bukan rahasia.</li>
              <li>Layar ini dipakai di testnet; belum ada audit mainnet.</li>
            </ul>
          </section>
        </>
      ) : null}
    </div>
  )
}

export default ProvePage
