import { it, expect } from 'vitest'
import { createRequire } from 'node:module'
import { Keypair, StrKey } from '@stellar/stellar-sdk'
import { createSignerService, signerServer } from '../src/signerService.mjs'
import { runnerPreflight } from '../src/preflight.mjs'
import { createSafeLogger } from '../src/safeLogger.mjs'
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')
const ring = 'active:' + Buffer.alloc(32, 2).toString('base64')
const env = {
  RUNNER_MODE: 'testnet',
  STELLAR_NETWORK_ID: 'stellar-testnet',
  RUNNER_PROXY_KEY: 'synthetic',
  RUNNER_SESSION_KEY_ENCRYPTION_KEYS: ring,
}
it('isolates testnet and shadow', () => {
  expect(runnerPreflight({ env }).ok).toBe(true)
  expect(runnerPreflight({ env: { ...env, STELLAR_NETWORK: 'testnet' } }).ok).toBe(true)
  expect(runnerPreflight({ env: { STELLAR_NETWORK: 'mainnet' } }).ok).toBe(true)
  for (const patch of [
    { RUNNER_MODE: undefined },
    { RUNNER_MODE: 'live' },
    { STELLAR_NETWORK_ID: 'mainnet' },
    { NETWORK_PASSPHRASE: 'Public Global Stellar Network ; September 2015' },
    { STELLAR_NETWORK_PASSPHRASE: 'Public Global Stellar Network' },
    { RUNNER_SESSION_KEY_ENCRYPTION_KEYS: 'bad' },
    { HARNESS_RUNNER_INGEST_SECRET: 'synthetic' },
    { RELAYER_URL: 'x' },
    { KEEPER_URL: 'x' },
    { STELLAR_FOO_SECRET: 'x' },
    { BYOK_X: 'x' },
    { USER_TOKEN: 'x' },
  ])
    expect(() => runnerPreflight({ env: { ...env, ...patch } })).toThrow()
})
it.each(['mainnet', 'stellar-testnet', 'TESTNET', 'testnet ', '', null, false])(
  'rejects STELLAR_NETWORK=%j despite a testnet ID',
  (STELLAR_NETWORK) => {
    expect(() => runnerPreflight({ env: { ...env, STELLAR_NETWORK } })).toThrow()
  }
)
it('issues public data only and signs with role-bound keys', async () => {
  const db = new DatabaseSync(':memory:'),
    service = createSignerService(db, ring),
    server = signerServer(service, env.RUNNER_PROXY_KEY)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const owner = Keypair.random().publicKey(),
      body = JSON.stringify({ owner, playbook_digest: 'a'.repeat(64) })
    const post = (key) =>
      fetch('http://127.0.0.1:' + server.address().port + '/internal/signers', {
        method: 'POST',
        headers: { 'x-vf-runner-key': key },
        body,
      })
    expect((await post('wrong')).status).toBe(401)
    const result = await (await post('synthetic')).json()
    expect(Object.keys(result).sort()).toEqual([
      'created_at',
      'entry_public_key_hex',
      'exit_public_key_hex',
      'signer_set_id',
    ])
    expect(result.entry_public_key_hex).not.toBe(result.exit_public_key_hex)
    const grant = { owner, ...result },
      payload = Buffer.alloc(32)
    for (const role of ['entry', 'exit']) {
      const sig = service.sign(grant, role, payload)
      expect(sig.length).toBe(role === 'entry' ? 64 : 65)
      if (role === 'exit') expect(sig[0]).toBe(1)
      expect(
        Keypair.fromPublicKey(
          StrKey.encodeEd25519PublicKey(Buffer.from(result[role + '_public_key_hex'], 'hex'))
        ).verify(payload, sig.subarray(-64))
      ).toBe(true)
    }
    const row = db.prepare('SELECT * FROM runner_signer_sets').get()
    expect(row.entry_envelope).toMatch(/^v1\.active\./)
    const seed = Keypair.random().secret()
    expect(
      JSON.stringify(createSafeLogger({ sink: () => {} }).info(seed, { ...row, code: seed }))
    ).not.toContain(seed)
    db.exec('UPDATE runner_signer_sets SET entry_envelope=exit_envelope')
    expect(() => service.sign(grant, 'entry', payload)).toThrow()
    const other = Keypair.random().publicKey()
    db.prepare('UPDATE runner_signer_sets SET owner=?').run(other)
    expect(() => service.sign({ ...grant, owner: other }, 'exit', payload)).toThrow()
  } finally {
    server.close()
    db.close()
  }
})
