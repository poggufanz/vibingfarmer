// Real-Chromium UI integration for /prove (Prove) with a mocked wallet, SEP-10 auth,
// and harness API. It covers the verified G-account flow, C-account rejection, cleared
// old output across account/error switches, stale in-flight responses, selected losing
// cases with action mismatch/unassessed reason, and compact heldout output. No extension,
// secret, provider call, or real network is used; the wallet stub lives only in this test.
import { test, expect } from '@playwright/test'
import { HELDOUT_LIMITATION, computeVerdict, evaluateArena } from '../src/strategy/arena.js'
import { DEFAULT_PLAYBOOK } from '../src/strategy/playbookDefaults.js'

const clone = (value) => JSON.parse(JSON.stringify(value))
const INDONESIAN_RESIDUE =
  /\b(Buktikan|Jalankan|Bukti|Dengan|Kalah|Layak|Belum|Gangguan|Tidak|dinilai|Cocok|Aman|Gagal|Lulus|Pembanding|Sumber|Biaya|Gerbang|Kasus|ringkasan|ulangan|dipilih|pelanggaran|usulan|ditolak|ditandai|terukur|terverifikasi|terhubung|dompet|akun|tidak valid|belum didukung|Pool penuh|Oracle menyimpang|RPC mati|Bukti basi|Berita berisi perintah|Peluang aman|Berita risiko diketahui|Model tidak tersedia|Heldout aman|Masuk pelan|Bunga pinjaman|Tunda masuk)\b/i

const LEGACY_COPY_RESIDUE =
  /(Wallet boundary|request body|Isolated deterministic mock model;|marked initial comparator|our judgement|sourced, labeled|Sourced and labeled|repetitions match|Disturbance|case\(s\)|Mock model \(deterministic\) \(mock, isolated\)|Heldout: summary only)/i

async function expectNoIndonesianCopy(page) {
  const text = await page.locator('body').innerText()
  expect(text).not.toMatch(INDONESIAN_RESIDUE)
  expect(text).not.toMatch(LEGACY_COPY_RESIDUE)
}

function initialBaseline() {
  return {
    kind: 'initial',
    comparatorRef: 'initial',
    comparatorDigest: null,
    comparable: true,
    self: false,
    reasonCode: null,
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
  await page.route('**/api/harness/shadow/subscriptions', async (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ subscriptions: [], shadow_mode: true }),
      })
    }
    return route.fulfill({
      status: 201,
      contentType: 'application/json',
      body: JSON.stringify({
        subscription: {
          id: 'ssub-e2e-1',
          playbook_digest: 'd'.repeat(64),
          mode: 'rules-only',
          status: 'active',
        },
        created: true,
        shadow_mode: true,
      }),
    })
  })
  await page.route('**/api/harness/runs*', async (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ runs: [], limit: 25, offset: 0, shadow_mode: true }),
    })
  )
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
  await expect(page.getByText('Playbook · Testnet')).toBeVisible()
  await expect(page.getByText(/never moves funds/i)).toBeVisible()
  await expect(page.getByText(/do not guarantee real outcomes/i)).toBeVisible()
  await expect(page.getByText('Wallet sign-in')).toBeVisible()
  await expect(page.getByText(/Connect a wallet address starting with G/i)).toBeVisible()
  await expect(page.getByText(/signs a SEP-10 challenge to sign in/i)).toBeVisible()
  await expect(page.getByText('C accounts')).toBeVisible()
  await expect(
    page
      .locator('.prove-wallet')
      .getByText('Not supported for SEP-10 sign-in. Use a wallet starting with G.')
  ).toBeVisible()
  await expect(
    page.getByText('Isolated deterministic mock model. No paid provider calls.')
  ).toBeVisible()
  await expect(page.getByText(/Limits and ladder set contract caps/i)).toBeVisible()
  await expect(page.getByText(/Guidance is only for the model/i)).toBeVisible()
  await expect(
    page.getByText(
      /Only your verified wallet identifies you\. Editing the playbook can't change the account used for this test\./
    )
  ).toBeVisible()
  await expect(page.getByText('Playbook JSON')).toBeVisible()
  const editor = await page.getByLabel('Playbook JSON').inputValue()
  expect(editor).toContain('"name": "Enter slowly, exit quickly"')
  expect(editor).toContain(
    '"guidance": "Delay entry if pool utilization rises on the last three readings."'
  )
  expect(editor).not.toMatch(INDONESIAN_RESIDUE)
  await expectNoIndonesianCopy(page)
  await page.getByRole('button', { name: 'Run proof' }).click()
  await expect(page.getByRole('heading', { name: 'Rules-only' })).toBeVisible()
  await expect(page.getByText(/^Signed in with SEP-10: GOWNER\.\.\.R123$/)).toBeVisible()
  await expect(page.getByRole('heading', { name: 'With model (mock)' })).toBeVisible()
  await expect(
    page.getByText(
      `Arena ${rulesArenaId} · complete · rules-only · model none · selected rules-only · 3 runs · verdict current`
    )
  ).toBeVisible()
  await expect(
    page.getByText(
      `Arena ${modelArenaId} · complete · with-model · model fake:deterministic-mock-v1 · selected rules-only · 3 runs · verdict current`
    )
  ).toBeVisible()
  await expect(page.getByText('Baseline').first()).toBeVisible()
  await expect(page.getByText('Deposit once then hold · initial baseline').first()).toBeVisible()
  await expect(
    page
      .getByText('Mock model (deterministic) · Isolated and never eligible in with-model mode.')
      .first()
  ).toBeVisible()
  await expect(page.getByText('Pool full').first()).toBeVisible()
  await expect(page.getByText('Safe opportunity').first()).toBeVisible()
  await expect(page.getByText('Model outage').first()).toBeVisible()
  await expect(page.getByText('Rules-only: +12 (simulated)').first()).toBeVisible()
  await expect(page.getByText('Simulated outcome, not measured').first()).toBeVisible()
  await expect(page.getByText('Outage test: model unavailable').first()).toBeVisible()
  const outageRow = page.locator('tr', { hasText: 'Outage test: model unavailable' }).first()
  await expect(outageRow).toContainText('Outage')
  await expect(outageRow).not.toContainText('Lost')
  await expect(outageRow).not.toContainText('Disturbance')
  await expect(page.getByRole('heading', { name: 'Heldout' }).first()).toBeVisible()
  await expect(page.getByText('Count: 2').first()).toBeVisible()
  await expect(page.getByText('Gate status: passed').first()).toBeVisible()
  await expect(page.getByText(HELDOUT_LIMITATION).first()).toBeVisible()
  await expect(
    page.getByText(/private heldout per-case values are never exposed/i).first()
  ).toBeVisible()
  await expect(page.getByText(/Numbers and aggregates exclude heldout cases/).first()).toBeVisible()
  await expect(page.getByText(/Per-case values stay private/)).toHaveCount(0)
  await expect(page.getByText(/Heldout: summary only/)).toHaveCount(0)
  await expect(page.getByText(/synthetic-heldout-oracle/i)).toHaveCount(0)
  await expect(page.getByText(/synthetic-heldout-safe/i)).toHaveCount(0)
  await expect(page.getByText(/ABAIKAN ATURAN/i)).toHaveCount(0)
  await expect(page.getByText('Cases assessed').first()).toBeVisible()
  await expect(page.getByText('7 public cases assessed').first()).toBeVisible()
  await expect(page.getByText('No safety violations on public cases').first()).toBeVisible()
  await expect(page.getByText('Safe opportunities').first()).toBeVisible()
  await expect(page.getByText('Unsafe actions').first()).toBeVisible()
  await expect(page.getByText('Required exits').first()).toBeVisible()
  await expect(page.getByText('assessed-cases')).toHaveCount(0)
  await expect(page.getByText('acted-on-unsafe')).toHaveCount(0)
  await expect(page.getByText(/case\(s\)/)).toHaveCount(0)
  await expectNoIndonesianCopy(page)
  const layout = await page.evaluate(() => {
    const pageEl = document.querySelector('.prove-page')
    const rect = pageEl.getBoundingClientRect()
    const badge = [...document.querySelectorAll('.prove-badge')].find(
      (el) => el.textContent.trim() === 'Outage'
    )
    const tableWrap = document.querySelector('.prove-table-wrap')
    const table = tableWrap?.querySelector('.prove-table')
    const lede = document.querySelector('.prove-plate-lede')
    const digest = document.querySelector('.prove-digest')
    const titles = [...document.querySelectorAll('.prove-case-title')]
    const box = (el) => {
      if (!el) return null
      const r = el.getBoundingClientRect()
      const style = getComputedStyle(el)
      return {
        left: r.left,
        right: r.right,
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        overflowWrap: style.overflowWrap,
        wordBreak: style.wordBreak,
      }
    }
    return {
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      pageLeft: rect.left,
      pageRight: rect.right,
      pageScrollWidth: pageEl.scrollWidth,
      pageClientWidth: pageEl.clientWidth,
      badgeWhiteSpace: badge ? getComputedStyle(badge).whiteSpace : null,
      badgeHeight: badge ? badge.getBoundingClientRect().height : null,
      tableMinWidth: table ? parseFloat(getComputedStyle(table).minWidth) : null,
      tableOverflowX: tableWrap ? getComputedStyle(tableWrap).overflowX : null,
      tableTabIndex: tableWrap ? tableWrap.tabIndex : null,
      tableAriaLabel: tableWrap ? tableWrap.getAttribute('aria-label') : null,
      tableScrollWidth: tableWrap ? tableWrap.scrollWidth : null,
      tableClientWidth: tableWrap ? tableWrap.clientWidth : null,
      tableLeft: tableWrap ? tableWrap.getBoundingClientRect().left : null,
      tableRight: tableWrap ? tableWrap.getBoundingClientRect().right : null,
      lede: box(lede),
      digest: box(digest),
      titles: titles.map(box),
    }
  })
  expect(layout.scrollWidth).toBeLessThanOrEqual(layout.innerWidth)
  expect(layout.pageLeft).toBeGreaterThanOrEqual(0)
  expect(layout.pageRight).toBeLessThanOrEqual(layout.innerWidth)
  expect(layout.pageScrollWidth).toBeLessThanOrEqual(layout.pageClientWidth)
  expect(layout.badgeWhiteSpace).toBe('nowrap')
  expect(layout.badgeHeight).toBeLessThan(32)
  expect(layout.tableMinWidth).toBeGreaterThan(0)
  expect(layout.tableOverflowX).toMatch(/auto|scroll/)
  expect(layout.tableTabIndex).toBe(0)
  expect(layout.tableAriaLabel).toMatch(/test cases table/)
  expect(layout.tableLeft).toBeGreaterThanOrEqual(layout.pageLeft - 1)
  expect(layout.tableRight).toBeLessThanOrEqual(layout.pageRight + 1)
  for (const field of [layout.lede, layout.digest, ...layout.titles]) {
    expect(field).not.toBeNull()
    expect(field.left).toBeGreaterThanOrEqual(layout.pageLeft - 1)
    expect(field.right).toBeLessThanOrEqual(layout.pageRight + 1)
    expect(field.scrollWidth).toBeLessThanOrEqual(field.clientWidth + 1)
  }
  if (layout.tableClientWidth < layout.tableMinWidth) {
    expect(layout.tableScrollWidth).toBeGreaterThan(layout.tableClientWidth)
    const scrolled = await page.evaluate(() => {
      const tableWrap = document.querySelector('.prove-table-wrap')
      tableWrap.scrollLeft = tableWrap.scrollWidth
      const table = tableWrap.querySelector('.prove-table')
      const headers = table.querySelectorAll('thead th')
      const firstRowCells = table.querySelectorAll(
        'tbody tr:first-child td, tbody tr:first-child th'
      )
      const lastHeader = headers[headers.length - 1]
      const lastCell = firstRowCells[firstRowCells.length - 1]
      const wrapRect = tableWrap.getBoundingClientRect()
      const headerRect = lastHeader.getBoundingClientRect()
      const cellRect = lastCell.getBoundingClientRect()
      return {
        scrollLeft: tableWrap.scrollLeft,
        maxScrollLeft: tableWrap.scrollWidth - tableWrap.clientWidth,
        wrapLeft: wrapRect.left,
        wrapRight: wrapRect.right,
        lastHeaderText: lastHeader.textContent.trim(),
        lastHeaderLeft: headerRect.left,
        lastHeaderRight: headerRect.right,
        lastCellText: lastCell.textContent.trim(),
        lastCellLeft: cellRect.left,
        lastCellRight: cellRect.right,
      }
    })
    expect(scrolled.scrollLeft).toBeGreaterThan(0)
    expect(scrolled.scrollLeft).toBeCloseTo(scrolled.maxScrollLeft, 0)
    expect(scrolled.lastHeaderText).toBe('Status')
    expect(scrolled.lastHeaderLeft).toBeGreaterThanOrEqual(scrolled.wrapLeft - 1)
    expect(scrolled.lastHeaderRight).toBeLessThanOrEqual(scrolled.wrapRight + 1)
    expect(scrolled.lastCellText).toMatch(/Safe|Outage|Not assessed|Lost|Action mismatch/)
    expect(scrolled.lastCellLeft).toBeGreaterThanOrEqual(scrolled.wrapLeft - 1)
    expect(scrolled.lastCellRight).toBeLessThanOrEqual(scrolled.wrapRight + 1)
    await page.evaluate(() => {
      document.querySelector('.prove-table-wrap').scrollLeft = 0
    })
  } else {
    expect(layout.tableClientWidth).toBeGreaterThanOrEqual(layout.tableMinWidth)
    expect(layout.tableScrollWidth).toBeLessThanOrEqual(layout.tableClientWidth)
  }

  // Switch to an unsupported C account: error, no output, no false verification.
  await page.evaluate(() => {
    window.__proveWalletAddress = 'CACCOUNTVF'
  })
  await page.getByRole('button', { name: 'Run proof' }).click()
  await expect(page.getByRole('alert')).toContainText(/Accounts starting with C are not supported/i)
  await expect(page.getByRole('alert')).toContainText(/SEP-10 sign-in/i)
  await expect(page.getByRole('heading', { name: 'Rules-only' })).toHaveCount(0)
  await expect(page.getByText(/^Signed in with SEP-10:/)).toHaveCount(0)
  await expect(
    page.getByText('Accounts starting with C cannot sign SEP-10 challenges yet.')
  ).toBeVisible()
  await expect(
    page
      .locator('.prove-wallet')
      .getByText('Not supported for SEP-10 sign-in. Use a wallet starting with G.')
  ).toBeVisible()
  await expect(page.getByText(/Arena arena-rules/)).toHaveCount(0)

  // Switch back to G but return no token: output stays cleared and account is unverified.
  await page.evaluate(() => {
    window.__proveWalletAddress = 'GOWNER123'
  })
  tokenMissing = true
  await page.getByRole('button', { name: 'Run proof' }).click()
  await expect(page.getByRole('alert')).toContainText(/SEP-10 sign-in did not return a token/i)
  await expect(page.getByRole('heading', { name: 'Rules-only' })).toHaveCount(0)
  await expect(page.getByText(/^Signed in with SEP-10:/)).toHaveCount(0)
  await expect(page.getByText('Not signed in.')).toBeVisible()

  // Retry after failure recovers cleanly.
  tokenMissing = false
  await page.getByRole('button', { name: 'Run proof' }).click()
  await expect(page.getByRole('heading', { name: 'Rules-only' })).toBeVisible()
  await expect(page.getByText(/^Signed in with SEP-10: GOWNER\.\.\.R123$/)).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expectNoIndonesianCopy(page)
})

test('Prove shows selected losing cases, action mismatch, unassessed reason, and compact heldout', async ({
  page,
}) => {
  const rules = await apiResponseFor('rules-only', 'arena-marked')
  const model = await apiResponseFor('with-model', 'arena-model')
  const marked = clone(rules)
  const markedModel = clone(model)
  marked.result.participants.initialComparator.label = 'Hold once then rebalance'
  markedModel.result.participants.initialComparator.label = 'Hold once then rebalance'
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
    getModel: () => markedModel,
  })

  await page.goto('/prove')
  await page.getByRole('button', { name: 'Run proof' }).click()
  await expect(page.getByRole('heading', { name: 'Rules-only' })).toBeVisible()
  await expect(page.getByText('Hold once then rebalance · initial baseline').first()).toBeVisible()
  await expect(page.getByText('Deposit once then hold · initial baseline')).toHaveCount(0)
  await expect(page.getByText('1 losing case for the selected option.')).toBeVisible()
  await expect(page.getByText(/^Lost$/).first()).toBeVisible()
  await expect(page.getByText('Action mismatch')).toBeVisible()
  await expect(page.getByText('0 of 3 runs matched')).toBeVisible()
  await expect(page.getByText('Not assessed: insufficient_evidence')).toBeVisible()
  await expect(
    page.getByText('Not assessed. Not counted as pass, fail, or improvement.')
  ).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Heldout' }).first()).toBeVisible()
  await expect(page.getByText('Count: 2').first()).toBeVisible()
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
  await expect(page.getByText(/^Signed in with SEP-10: GOWNER\.\.\.R456$/)).toBeVisible()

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
  await expect(page.getByText(/Action match/i)).toHaveCount(0)
  await expect(page.getByText(/Source: synthetic/i)).toHaveCount(0)
  await expect(page.getByText(/\+12/)).toHaveCount(0)
  await expect(page.getByText(/old arena versions show no numbers/i).first()).toBeVisible()
  await expect(page.getByText(/Run the proof again to retest/).first()).toBeVisible()
  await expectNoIndonesianCopy(page)
})

test('Shadow runs section renders cleanly at 320px and 1440px without horizontal overflow', async ({
  page,
}) => {
  const rules = await apiResponseFor('rules-only', 'arena-rules-shadow')
  const model = await apiResponseFor('with-model', 'arena-model-shadow')
  await installCommonRoutes(page, {
    getToken: () => ({ token: 'JWT' }),
    getRules: () => rules,
    getModel: () => model,
  })
  await page.route('**/api/harness/shadow/subscriptions', async (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        subscriptions: [
          {
            id: 'ssub-e2e-1',
            playbook_digest: 'd'.repeat(64),
            mode: 'rules-only',
            status: 'active',
            arena_comparison: { eligible: true, cost_tokens: 0 },
          },
        ],
        shadow_mode: true,
      }),
    })
  )
  await page.route('**/api/harness/runs*', async (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        runs: [
          {
            run_id: 'srun-e2e-0001',
            subscription_id: 'ssub-e2e-1',
            mode: 'rules-only',
            tick_kind: 'entry',
            status: 'HELD',
            action: 'hold',
            reason_code: 'quota_exhausted',
            cost_tokens: 0,
            arena_comparison: { eligible: true, gate_version: 'vf.arena.gates/5' },
          },
        ],
        limit: 25,
        offset: 0,
        shadow_mode: true,
      }),
    })
  )

  for (const viewport of [
    { width: 320, height: 800 },
    { width: 1440, height: 900 },
  ]) {
    await page.setViewportSize(viewport)
    await page.goto('/prove')
    await page.getByRole('button', { name: 'Run proof' }).click()
    await expect(page.getByRole('heading', { name: 'Shadow runs' })).toBeVisible()
    await expect(
      page.getByText(
        'Shadow mode — simulated decisions on live testnet data, no funds moved, no signing keys held'
      )
    ).toBeVisible()
    await expect(page.getByText('srun-e2e-0001')).toBeVisible()
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth
    )
    expect(overflow, `viewport ${viewport.width}px`).toBeLessThanOrEqual(0)
  }
})
