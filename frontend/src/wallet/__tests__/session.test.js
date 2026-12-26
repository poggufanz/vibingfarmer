// frontend/src/wallet/session.test.js
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { installChromeMock } from '../testUtils.js'
import { encryptSecret, saveWallet } from '../vault.js'
import { unlock, getUnlocked, lock, isUnlocked, touch } from '../session.js'

const SESSION_KEY = 'vf_classic_session'
const IDLE_MS = 600000

// Real secret/address pairing (also used in classicAccount.test.js) — unlock() now verifies the
// decrypted secret actually derives the publicKey it was asked to unlock, so the fixture's
// declared publicKey can no longer be an arbitrary label.
const SECRET = 'SBGWSG6BTNCKCOB3DIFBGCVMUPQFYPA2G4O34RMTB343OYPXU5DJDVMN'
const PUBLIC_KEY = 'GDRXE2BQUC3AZNPVFSCEZ76NJ3WWL25FYFK6RGZGIEKWE4SOOHSUJUJ6'

let bags
beforeEach(async () => {
  bags = installChromeMock()
  const blob = await encryptSecret(SECRET, 'pw12pw12pw12')
  await saveWallet({ label: 'A', publicKey: PUBLIC_KEY, blob, createdAt: 1 })
})

describe('session', () => {
  it('unlock caches the derived KEY (not the raw secret) and unlocks', async () => {
    await unlock(PUBLIC_KEY, 'pw12pw12pw12')
    expect(await isUnlocked()).toBe(true)
    const raw = JSON.stringify(bags.session)
    expect(raw).not.toContain(SECRET)
    const u = await getUnlocked()
    expect(u.publicKey).toBe(PUBLIC_KEY)
    expect(u.key).toBeDefined()
  })

  it('wrong password does not unlock', async () => {
    await expect(unlock(PUBLIC_KEY, 'nope-nope-nope')).rejects.toThrow()
    expect(await isUnlocked()).toBe(false)
  })

  it('lock clears the session', async () => {
    await unlock(PUBLIC_KEY, 'pw12pw12pw12')
    await lock()
    expect(await isUnlocked()).toBe(false)
    expect(await getUnlocked()).toBeNull()
  })

  it('unlock rejects a wallet record whose blob does not derive the declared public key (fail closed)', async () => {
    // Same secret, but saved under a DIFFERENT declared publicKey — a corrupt/tampered record.
    const blob = await encryptSecret(SECRET, 'pw12pw12pw12')
    await saveWallet({ label: 'bad', publicKey: 'GNOTTHEDERIVEDKEY', blob, createdAt: 2 })
    await expect(unlock('GNOTTHEDERIVEDKEY', 'pw12pw12pw12')).rejects.toThrow(/mismatch/)
    expect(await isUnlocked()).toBe(false)
  })

  it('isUnlocked(expectedPublicKey) answers false for a session unlocked under a different address', async () => {
    await unlock(PUBLIC_KEY, 'pw12pw12pw12')
    expect(await isUnlocked(PUBLIC_KEY)).toBe(true)
    expect(await isUnlocked('GSOMEOTHERADDRESSENTIRELY')).toBe(false)
  })

  it('stores the expiry with the session and touch extends it and its alarm', async () => {
    const createAlarm = vi.fn()
    globalThis.chrome.alarms.create = createAlarm
    vi.useFakeTimers()
    const start = new Date('2026-12-27T00:00:00.000Z').getTime()
    vi.setSystemTime(start)
    try {
      await unlock(PUBLIC_KEY, 'pw12pw12pw12')
      expect(bags.session[SESSION_KEY].expiresAt).toBe(start + IDLE_MS)
      expect(createAlarm).toHaveBeenLastCalledWith('vf_classic_autolock', {
        when: start + IDLE_MS,
      })

      vi.setSystemTime(start + 4 * 60_000)
      const alarmCallsBeforeRead = createAlarm.mock.calls.length
      const storedBeforeRead = bags.session[SESSION_KEY].expiresAt
      await isUnlocked(PUBLIC_KEY)
      await getUnlocked()
      expect(bags.session[SESSION_KEY].expiresAt).toBe(storedBeforeRead)
      expect(createAlarm).toHaveBeenCalledTimes(alarmCallsBeforeRead)

      await touch()
      expect(bags.session[SESSION_KEY].expiresAt).toBe(start + 4 * 60_000 + IDLE_MS)
      expect(createAlarm).toHaveBeenLastCalledWith('vf_classic_autolock', {
        when: start + 4 * 60_000 + IDLE_MS,
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('rejects and removes an expired session from getUnlocked and isUnlocked', async () => {
    vi.useFakeTimers()
    const start = new Date('2026-12-27T00:00:00.000Z').getTime()
    vi.setSystemTime(start)
    try {
      await unlock(PUBLIC_KEY, 'pw12pw12pw12')
      vi.setSystemTime(start + IDLE_MS + 1)
      expect(await isUnlocked(PUBLIC_KEY)).toBe(false)
      expect(bags.session[SESSION_KEY]).toBeUndefined()

      await unlock(PUBLIC_KEY, 'pw12pw12pw12')
      vi.setSystemTime(start + 2 * IDLE_MS + 2)
      expect(await getUnlocked()).toBeNull()
      expect(bags.session[SESSION_KEY]).toBeUndefined()

      await unlock(PUBLIC_KEY, 'pw12pw12pw12')
      vi.setSystemTime(start + 3 * IDLE_MS + 3)
      await touch()
      expect(bags.session[SESSION_KEY]).toBeUndefined()
      expect(await isUnlocked(PUBLIC_KEY)).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('treats a legacy session without an expiry as locked and removes it', async () => {
    bags.session[SESSION_KEY] = { publicKey: PUBLIC_KEY, jwk: {} }
    expect(await isUnlocked(PUBLIC_KEY)).toBe(false)
    expect(bags.session[SESSION_KEY]).toBeUndefined()

    bags.session[SESSION_KEY] = { publicKey: PUBLIC_KEY, jwk: {} }
    expect(await getUnlocked()).toBeNull()
    expect(bags.session[SESSION_KEY]).toBeUndefined()
  })
})
