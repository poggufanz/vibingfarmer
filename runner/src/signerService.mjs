import { createHash, timingSafeEqual, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { Keypair, StrKey } from '@stellar/stellar-sdk'
import { createSecretEnvelope, parseSecretKeyring } from '../../relayer/src/secretEnvelope.mjs'
const hash = (v) => createHash('sha256').update(v).digest()
const aad = (owner, id, role) => ['vf.runner.signer/v1', owner, id, role].join('|')
export function createSignerService(db, ring) {
  const box = createSecretEnvelope(parseSecretKeyring(ring))
  db.exec(
    'CREATE TABLE IF NOT EXISTS runner_signer_sets(id TEXT PRIMARY KEY,owner TEXT NOT NULL,playbook_digest TEXT NOT NULL,entry_envelope TEXT NOT NULL,exit_envelope TEXT NOT NULL,created_at TEXT NOT NULL)'
  )
  return {
    issue({ owner, playbook_digest: digest }) {
      if (
        typeof owner !== 'string' ||
        !StrKey.isValidEd25519PublicKey(owner) ||
        typeof digest !== 'string' ||
        !/^[a-f0-9]{64}$/.test(digest)
      )
        throw new TypeError('Invalid request')
      const id = randomUUID(),
        created_at = new Date().toISOString(),
        entry = Keypair.random(),
        exit = Keypair.random()
      if (entry.publicKey() === exit.publicKey()) throw new Error('Invalid keys')
      db.prepare('INSERT INTO runner_signer_sets VALUES (?,?,?,?,?,?)').run(
        id,
        owner,
        digest,
        box.seal(entry.secret(), aad(owner, id, 'entry')),
        box.seal(exit.secret(), aad(owner, id, 'exit')),
        created_at
      )
      return {
        signer_set_id: id,
        entry_public_key_hex: entry.rawPublicKey().toString('hex'),
        exit_public_key_hex: exit.rawPublicKey().toString('hex'),
        created_at,
      }
    },
    sign({ owner, signer_set_id: id }, role, payload) {
      if (!['entry', 'exit'].includes(role) || payload?.length !== 32)
        throw new Error('Invalid signing request')
      const row = db
        .prepare('SELECT * FROM runner_signer_sets WHERE owner=? AND id=?')
        .get(owner, id)
      if (!row) throw new Error('Unknown signer')
      const key = Keypair.fromSecret(
        box.open(row[role + '_envelope'], aad(owner, id, role)).plaintext
      )
      const sig = key.sign(Buffer.from(payload))
      return role === 'entry' ? sig : Buffer.concat([Buffer.from([1]), sig])
    },
  }
}
export function signerServer(service, proxyKey) {
  if (!proxyKey?.trim()) throw new Error('Missing proxy key')
  const expected = hash(proxyKey)
  return createServer({ requestTimeout: 10000 }, async (req, res) => {
    const finish = (code, data = {}) =>
      res
        .writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        .end(JSON.stringify(data))
    if (req.method !== 'POST' || req.url !== '/internal/signers') return finish(404)
    if (!timingSafeEqual(expected, hash(req.headers['x-vf-runner-key'] ?? ''))) return finish(401)
    try {
      let size = 0
      const chunks = []
      for await (const chunk of req) {
        size += chunk.length
        if (size > 1024) return finish(413)
        chunks.push(chunk)
      }
      const body = JSON.parse(Buffer.concat(chunks).toString())
      if (Object.keys(body).length !== 2) return finish(400)
      return finish(201, service.issue(body))
    } catch (err) {
      return finish(err instanceof SyntaxError || err instanceof TypeError ? 400 : 503)
    }
  })
}
