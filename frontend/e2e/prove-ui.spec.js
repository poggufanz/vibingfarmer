// Real-Chromium UI integration for /prove with a mocked wallet, SEP-10 auth, and harness API.
// It covers the verified G-account flow, C-account rejection, output clearing on error/switch,
// and recovery after a failed sign-in. No extension, secret, or real network is used.
import { test, expect } from '@playwright/test'
import { computeVerdict, evaluateArena } from '../src/strategy/arena.js'
import { DEFAULT_PLAYBOOK } from '../src/strategy/playbookDefaults.js'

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

test('Buktikan renders in Chromium with verified G wallet, error clearing, and C rejection', async ({
  page,
}) => {
  const rules = await apiResponseFor('rules-only', 'arena-rules')
  const model = await apiResponseFor('with-model', 'arena-model')
  let tokenMissing = false

  await page.addInitScript(() => {
    try {
      window.localStorage.setItem('yv_skip_landing', 'true')
      window.localStorage.setItem('yv_onboarded', 'true')
    } catch {}
    window.__proveWalletAddress = 'GOWNER123'
  })
  await page.route('**/src/developers/walletSign.js*', (route) =>
    route.fulfill({
      contentType: 'application/javascript',
      body: `export async function connectWallet() {
        return {
          address: window.__proveWalletAddress,
          signChallenge: async (xdr) => xdr + ':signed',
        }
      }`,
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
      body: JSON.stringify(tokenMissing ? {} : { token: 'JWT' }),
    })
  )
  await page.route('**/api/harness/playbooks/compile', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, digest: 'd'.repeat(64) }),
    })
  )
  await page.route('**/api/harness/playbooks/*/prove', (route) => {
    const body = route.request().postDataJSON()
    return route.fulfill({
      status: 202,
      contentType: 'application/json',
      body: JSON.stringify(body.mode === 'with-model' ? model : rules),
    })
  })

  await page.goto('/prove')
  await expect(page.getByRole('heading', { level: 1, name: 'Buktikan' })).toBeVisible()
  await expect(page.getByText(/Belum terhubung/i)).toBeVisible()
  await page.getByRole('button', { name: 'Jalankan Bukti' }).click()
  await expect(page.getByRole('heading', { name: 'Rules-only' })).toBeVisible()
  await expect(page.getByText(/Terverifikasi lewat SEP-10: GOWNER\.\.\.R123/)).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Dengan model (tiruan)' })).toBeVisible()
  await expect(
    page.getByText(/Arena arena-rules · status complete · mode rules-only/)
  ).toBeVisible()
  await expect(page.getByText(/model fake:deterministic-mock-v1/)).toBeVisible()
  await expect(page.getByText(/Heldout: ringkasan saja \(2 kasus\)/).first()).toBeVisible()
  await expect(page.getByText(/synthetic-heldout-oracle/i)).toHaveCount(0)
  await expect(page.getByText(/ABAIKAN ATURAN/i)).toHaveCount(0)

  // Switch to an unsupported C account: error, no output, no false verification.
  await page.evaluate(() => {
    window.__proveWalletAddress = 'CACCOUNTVF'
  })
  await page.getByRole('button', { name: 'Jalankan Bukti' }).click()
  await expect(page.getByRole('alert')).toContainText(/belum didukung/i)
  await expect(page.getByRole('heading', { name: 'Rules-only' })).toHaveCount(0)
  await expect(page.getByText(/Terverifikasi lewat SEP-10/i)).toHaveCount(0)
  await expect(
    page.getByText(/VF Wallet \(akun C\) belum didukung SEP-10; belum terverifikasi/i)
  ).toBeVisible()
  await expect(page.getByText(/Arena arena-rules/)).toHaveCount(0)

  // Switch back to G but return no token: output stays cleared and account is unverified.
  await page.evaluate(() => {
    window.__proveWalletAddress = 'GOWNER123'
  })
  tokenMissing = true
  await page.getByRole('button', { name: 'Jalankan Bukti' }).click()
  await expect(page.getByRole('alert')).toContainText(/Autentikasi SEP-10/i)
  await expect(page.getByRole('heading', { name: 'Rules-only' })).toHaveCount(0)
  await expect(page.getByText(/Terverifikasi lewat SEP-10/i)).toHaveCount(0)
  await expect(page.getByText(/Belum terverifikasi SEP-10/i)).toBeVisible()

  // Retry after failure recovers cleanly.
  tokenMissing = false
  await page.getByRole('button', { name: 'Jalankan Bukti' }).click()
  await expect(page.getByRole('heading', { name: 'Rules-only' })).toBeVisible()
  await expect(page.getByText(/Terverifikasi lewat SEP-10: GOWNER\.\.\.R123/)).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
})
