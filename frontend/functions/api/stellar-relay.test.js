import { describe, it, expect } from 'vitest'
import { onRequest } from './stellar-relay.js'

describe('stellar-relay pages function', () => {
  it('exports an onRequest handler', () => {
    expect(typeof onRequest).toBe('function')
  })
})

it('admits authenticated runner without browser headers to the durable gate', async () => {
  const response = await onRequest({
    request: new Request('https://local/api/stellar-relay', {
      method: 'POST',
      headers: { 'x-vf-runner-key': 'fixture', 'cf-connecting-ip': '192.0.2.1' },
      body: '{}',
    }),
    env: {
      RUNNER_PROXY_KEY: 'fixture',
      STELLAR_NETWORK_ID: 'stellar-testnet',
      STELLAR_NETWORK_PASSPHRASE: 'Test SDF Network ; September 2015',
    },
  })
  expect(response.status).toBe(503)
})
