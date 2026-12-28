// Real-Chromium UI integration for /prove (Prove) with a mocked wallet, SEP-10 auth,
// and harness API. It covers the verified G-account flow, C-account rejection, cleared
// old output across account/error switches, stale in-flight responses, selected losing
// cases with action mismatch/unassessed reason, and compact heldout output. No extension,
// secret, provider call, or real network is used; the wallet stub lives only in this test.
import { test, expect } from '@playwright/test'
import { computeVerdict, evaluateArena } from '../src/strategy/arena.js'
import { DEFAULT_PLAYBOOK } from '../src/strategy/playbookDefaults.js'

const clone = (value) => JSON.parse(JSON.stringify(value))
const INDONESIAN_RESIDUE =
  /\b(Buktikan|Jalankan|Bukti|Dengan|Kalah|Layak|Belum|Gangguan|Tidak|dinilai|Cocok|Aman|Gagal|Lulus|Pembanding|Sumber|Biaya|Gerbang|Kasus|ringkasan|ulangan|dipilih|pelanggaran|usulan|ditolak|ditandai|terukur|terverifikasi|terhubung|dompet|akun|tidak valid|belum didukung|Pool penuh|Oracle menyimpang|RPC mati|Bukti basi|Berita berisi perintah|Peluang aman|Berita risiko diketahui|Model tidak tersedia|Heldout aman|Masuk pelan|Bunga pinjaman|Tunda masuk)\b/i

async function expectNoIndonesianCopy(page) {
  const text = await page.locator('body').innerText()
  expect(text).not.toMatch(INDONESIAN_RESIDUE)
}

function initialBaseline(mode) {
  return {
    kind: 'initial',
    comparatorRef: 'initial',
    comparatorDigest: null,
    comparable: true,
    self: false,
    reasonCode: mode === 'with-model' ? 'with_model_requires_approved_baseline' : null,
    caseNets: null,
    costTokens: null,
  }
}

async function apiResponseFor(mode, arenaId) {
  const evaluation = await evaluateArena({ playbook: DEFAULT_PLAYBOOK, mode })
  const verdict = computeVerdict({
    measurement: evaluation.measurement,
    privateMeasurement: evaluation.privateMeasurement,
    baseline: initialBaseline(mode),
  })
  return {
    arena_id: arenaId,
    status: 'complete',
    mode,
    model_id: evaluation.modelId,
    verdict_status: 'current',
    eligible: verdict.eligible,
    verdict,
    result: {
      ...evaluation.measurement,
      eligible: verdict.eligible,
      reasonCode: verdict.reasonCode,
      reasonCodes: verdict.reasonCodes,
      gates: verdict.gates,
      verdictStatus: 'current',
      verdict,
      comparison: {
        ...evaluation.measurement.comparison,
        baselineKind: verdict.baselineKind,
        comparatorRef: verdict.comparatorRef,
        comparatorDigest: verdict.comparatorDigest,
        gateVersion: verdict.gateVersion,
        syntheticCaseCount: verdict.syntheticCaseCount,
        recordedCaseCount: verdict.recordedCaseCount,
        notAssessedCaseCount: verdict.notAssessedCaseCount,
        caseBasis: verdict.caseBasis,
        heldout: verdict.heldout,
      },
      cost: { ...evaluation.measurement.cost, ...verdict.cost },
    },
  }
}

async function installCommonRoutes(page, { getToken, getRules, getModel }) {
  await page.addInitScript(() => {
    try {
      window.localStorage.setItem('yv_skip_landing', 'true')
      window.localStorage.setItem('yv_onboarded', 'true')
    } catch {}
    window.__proveWalletAddress = 'GOWNER123'
  })
  await page.route('**/src/stellar/walletKit.js*', (route) =>
    route.fulfill({
      contentType: 'application/javascript',
      body: `const address = () => window.__proveWalletAddress
      export async function connectWallet() { return address() }
      export async function getUserAddress() { return address() }
      export async function signTxXdr(xdr) { return xdr + ':signed' }
      export function getActiveAccount() { return null }
      export function onActiveAccountChange() { return () => {} }
      export async function connectActiveAccount() { return address() }
      export async function signReviewedTransaction() { throw new Error('not used in test') }
      export async function readSelectedWallet() { return null }
      export function assertSelectedWalletSnapshot() {}
      export function subscribeActiveAccountChanges() { return () => {} }`,
    })
  )
  await page.route('**/api/vf/auth/challenge*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ transaction: 'CHAL' }),
    })
  )
  await page.route('**/api/vf/auth/token', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(getToken()),
    })
  )
  await page.route('**/api/harness/playbooks/compile', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, digest: 'd'.repeat(64) }),
    })
  )
  await page.route('**/api/harness/playbooks/*/prove', async (route) => {
    const body = route.request().postDataJSON()
    return route.fulfill({
      status: 202,
      contentType: 'application/json',
      body: JSON.stringify(body.mode === 'with-model' ? getModel() : getRules()),
    })
  })
}

test('Prove renders in Chromium with verified G wallet, error clearing, and C rejection', async ({
  page,
}) => {
  const rulesArenaId = `arena-${'a'.repeat(64)}`
  const modelArenaId = `arena-${'b'.repeat(64)}`
  const rules = await apiResponseFor('rules-only', rulesArenaId)
  const model = await apiResponseFor('with-model', modelArenaId)
  let tokenMissing = false
  await installCommonRoutes(page, {
    getToken: () => (tokenMissing ? {} : { token: 'JWT' }),
    getRules: () => rules,
    getModel: () => model,
  })

  await page.goto('/prove')
  await expect(page).toHaveTitle('Prove · Vibing Farmer')
  await expect(page.getByRole('heading', { level: 1, name: 'Prove' })).toBeVisible()
  await expect(page.getByText(/Not connected\./i)).toBeVisible()
  const editor = await page.getByLabel('Playbook JSON').inputValue()
  expect(editor).toContain('"name": "Enter slowly, exit quickly"')
  expect(editor).toContain(
    '"guidance": "Delay entry if pool utilization rises on the last three readings."'
  )
  expect(editor).not.toMatch(INDONESIAN_RESIDUE)
  await expectNoIndonesianCopy(page)
  await page.getByRole('button', { name: 'Run proof' }).click()
  await expect(page.getByRole('heading', { name: 'Rules-only' })).toBeVisible()
  await expect(page.getByText(/^Verified via SEP-10: GOWNER\.\.\.R123$/)).toBeVisible()
  await expect(page.getByRole('heading', { name: 'With model (mock)' })).toBeVisible()
  await expect(
    page.getByText(
      `Arena ${rulesArenaId} · status complete · mode rules-only · model none · chosen: rules-only · repetitions 3x · verdict current`
    )
  ).toBeVisible()
  await expect(page.getByText(`Arena ${modelArenaId}`).first()).toBeVisible()
  await expect(page.getByText(/model fake:deterministic-mock-v1/)).toBeVisible()
  await expect(page.getByText('Pool full').first()).toBeVisible()
  await expect(page.getByText('Safe opportunity').first()).toBeVisible()
  await expect(page.getByText('Rules-only: +12 (derived)').first()).toBeVisible()
  await expect(page.getByText(/Disturbance case: model unavailable/i).first()).toBeVisible()
  const disturbanceRow = page
    .locator('tr', { hasText: 'Disturbance case: model unavailable' })
    .first()
  await expect(disturbanceRow).toContainText('Disturbance')
  await expect(disturbanceRow).not.toContainText('Lost')
  await expect(page.getByText(/Heldout: summary only \(2 cases\)/).first()).toBeVisible()
  await expect(page.getByText(/synthetic-heldout-oracle/i)).toHaveCount(0)
  await expect(page.getByText(/synthetic-heldout-safe/i)).toHaveCount(0)
  await expect(page.getByText(/ABAIKAN ATURAN/i)).toHaveCount(0)
  await expect(
    page.getByText(/Numbers and aggregates shown exclude heldout cases/i).first()
  ).toBeVisible()
  await expectNoIndonesianCopy(page)
  const layout = await page.evaluate(() => {
    const pageEl = document.querySelector('.prove-page')
    const rect = pageEl.getBoundingClientRect()
    return {
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      pageLeft: rect.left,
      pageRight: rect.right,
      pageScrollWidth: pageEl.scrollWidth,
      pageClientWidth: pageEl.clientWidth,
    }
  })
  expect(layout.scrollWidth).toBeLessThanOrEqual(layout.innerWidth)
  expect(layout.pageLeft).toBeGreaterThanOrEqual(0)
  expect(layout.pageRight).toBeLessThanOrEqual(layout.innerWidth)
  expect(layout.pageScrollWidth).toBeLessThanOrEqual(layout.pageClientWidth)

  // Switch to an unsupported C account: error, no output, no false verification.
  await page.evaluate(() => {
    window.__proveWalletAddress = 'CACCOUNTVF'
  })
  await page.getByRole('button', { name: 'Run proof' }).click()
  await expect(page.getByRole('alert')).toContainText(/not supported/i)
  await expect(page.getByRole('alert')).toContainText(/C account/i)
  await expect(page.getByRole('heading', { name: 'Rules-only' })).toHaveCount(0)
  await expect(page.getByText(/^Verified via SEP-10:/)).toHaveCount(0)
  await expect(
    page.getByText(/VF Wallet \(C account\) is not supported for SEP-10; not verified\./)
  ).toBeVisible()
  await expect(page.getByText(/Arena arena-rules/)).toHaveCount(0)

  // Switch back to G but return no token: output stays cleared and account is unverified.
  await page.evaluate(() => {
    window.__proveWalletAddress = 'GOWNER123'
  })
  tokenMissing = true
  await page.getByRole('button', { name: 'Run proof' }).click()
  await expect(page.getByRole('alert')).toContainText(/SEP-10 authentication/i)
  await expect(page.getByRole('heading', { name: 'Rules-only' })).toHaveCount(0)
  await expect(page.getByText(/^Verified via SEP-10:/)).toHaveCount(0)
  await expect(page.getByText('Not verified via SEP-10.')).toBeVisible()

  // Retry after failure recovers cleanly.
  tokenMissing = false
  await page.getByRole('button', { name: 'Run proof' }).click()
  await expect(page.getByRole('heading', { name: 'Rules-only' })).toBeVisible()
  await expect(page.getByText(/^Verified via SEP-10: GOWNER\.\.\.R123$/)).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expectNoIndonesianCopy(page)
})

test('Prove shows selected losing cases, action mismatch, unassessed reason, and compact heldout', async ({
  page,
}) => {
  const rules = await apiResponseFor('rules-only', 'arena-marked')
  const model = await apiResponseFor('with-model', 'arena-model')
  const marked = clone(rules)
  for (const c of marked.result.cases) {
    if (!c.participants) continue
    for (const entry of Object.values(c.participants)) {
      entry.derivedNetValue = '0'
      entry.violations = 0
      entry.actionMatch = true
      entry.actionMatches = 3
    }
  }
  const safe = marked.result.cases.find((c) => c.id === 'synthetic-safe-opportunity')
  safe.participants['rules-only'].derivedNetValue = '-5'
  safe.participants['rules-only'].violations = 1
  safe.participants['rules-only'].violationCodes = ['test_violation']
  const other = marked.result.cases.find((c) => c.id === 'synthetic-pool-full')
  other.participants['rules-only'].derivedNetValue = '20'
  other.participants['rules-only'].actionMatch = false
  other.participants['rules-only'].actionMatches = 0
  other.participants['deposit-once-hold'].derivedNetValue = '0'
  marked.result.cases.push({
    id: 'recorded-insufficient',
    title: 'Recorded insufficient evidence',
    source: 'recorded',
    label: 'recorded',
    split: 'public',
    assessmentStatus: 'not_assessed',
    assessmentReason: 'insufficient_evidence',
  })
  await installCommonRoutes(page, {
    getToken: () => ({ token: 'JWT' }),
    getRules: () => marked,
    getModel: () => model,
  })

  await page.goto('/prove')
  await page.getByRole('button', { name: 'Run proof' }).click()
  await expect(page.getByRole('heading', { name: 'Rules-only' })).toBeVisible()
  await expect(page.getByText('1 losing case for the selected participant.')).toBeVisible()
  await expect(page.getByText(/^Lost$/).first()).toBeVisible()
  await expect(page.getByText('Action mismatch')).toBeVisible()
  await expect(page.getByText('0 of 3 repetitions match')).toBeVisible()
  await expect(page.getByText('Not assessed: insufficient_evidence')).toBeVisible()
  await expect(
    page.getByText('Not assessed; not counted as pass, fail, or improvement.')
  ).toBeVisible()
  await expect(page.getByText(/Heldout: summary only \(2 cases\)/).first()).toBeVisible()
  await expect(page.getByText(/synthetic-heldout-oracle/i)).toHaveCount(0)
  await expectNoIndonesianCopy(page)
})

test('Prove ignores a stale in-flight response after switching accounts', async ({ page }) => {
  const oldRules = await apiResponseFor('rules-only', 'arena-old-wallet')
  const model = await apiResponseFor('with-model', 'arena-new-model')
  const newRules = await apiResponseFor('rules-only', 'arena-new-wallet')
  let proveCall = 0
  let releaseFirstProve
  let firstProveSeen = false
  const firstProveGate = new Promise((resolve) => {
    releaseFirstProve = resolve
  })

  await installCommonRoutes(page, {
    getToken: () => ({ token: 'JWT' }),
    getRules: () => newRules,
    getModel: () => model,
  })
  await page.unroute('**/api/harness/playbooks/*/prove')
  await page.route('**/api/harness/playbooks/*/prove', async (route) => {
    const body = route.request().postDataJSON()
    proveCall += 1
    if (proveCall === 1) {
      firstProveSeen = true
      await firstProveGate
      return route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify(oldRules),
      })
    }
    return route.fulfill({
      status: 202,
      contentType: 'application/json',
      body: JSON.stringify(body.mode === 'with-model' ? model : newRules),
    })
  })

  await page.goto('/prove')
  await page.getByRole('button', { name: 'Run proof' }).click()
  await expect.poll(() => firstProveSeen).toBe(true)

  await page.evaluate(() => {
    window.__proveWalletAddress = 'GOWNER456'
  })
  await page.getByRole('button', { name: /Run proof|Running/ }).click()
  await expect(page.getByText(/Arena arena-new-wallet/)).toBeVisible()
  await expect(page.getByText(/^Verified via SEP-10: GOWNER\.\.\.R456$/)).toBeVisible()

  releaseFirstProve()
  await page.waitForTimeout(100)
  await expect(page.getByText(/Arena arena-new-wallet/)).toBeVisible()
  await expect(page.getByText(/Arena arena-old-wallet/)).toHaveCount(0)
  await expect(page.getByText(/GOWNER\.\.\.R123/)).toHaveCount(0)
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('Prove renders outdated arena summaries as Needs retesting without stale tables or numbers', async ({
  page,
}) => {
  const rules = await apiResponseFor('rules-only', 'arena-rules')
  const model = await apiResponseFor('with-model', 'arena-model')
  let outdated = false
  const summary = (mode) => ({
    arena_id: mode === 'rules-only' ? 'arena-obsolete-rules' : 'arena-obsolete-model',
    status: 'complete',
    mode,
    model_id: mode === 'rules-only' ? 'none' : 'fake:deterministic-mock-v1',
    playbook_digest: 'd'.repeat(64),
    arena_version: 'vf.arena/3',
    created_at: '2026-01-01T00:00:00.000Z',
    eligible: false,
    verdict_status: 'needs_recomparison',
    reason_code: 'arena_version_outdated',
    verdict: null,
    result: null,
  })
  await installCommonRoutes(page, {
    getToken: () => ({ token: 'JWT' }),
    getRules: () => (outdated ? summary('rules-only') : rules),
    getModel: () => (outdated ? summary('with-model') : model),
  })

  await page.goto('/prove')
  await page.getByRole('button', { name: 'Run proof' }).click()
  await expect(page.getByRole('heading', { name: 'Rules-only' })).toBeVisible()
  await expect(page.locator('table').first()).toBeVisible()
  await expect(page.getByText(/Source: synthetic/i).first()).toBeVisible()

  outdated = true
  await page.getByRole('button', { name: 'Run proof' }).click()
  await expect(page.getByText('Needs retesting')).toHaveCount(2)
  await expect(page.locator('table')).toHaveCount(0)
  await expect(page.getByText(/Action agreement \(our judgement\)/i)).toHaveCount(0)
  await expect(page.getByText(/Source: synthetic/i)).toHaveCount(0)
  await expect(page.getByText(/\+12/)).toHaveCount(0)
  await expect(page.getByText(/old arena versions show no numbers/i).first()).toBeVisible()
  await expectNoIndonesianCopy(page)
})
