import { describe, expect, it } from 'vitest'
import { baseSepolia } from 'viem/chains'
import { BASE_CHAIN } from '../sdkChain.js'

describe('Base SDK chain descriptor', () => {
  it('keeps the full viem baseSepolia chain metadata intact for SDK signing', () => {
    expect(BASE_CHAIN).toBe(baseSepolia)
    expect(BASE_CHAIN.id).toBe(84532)
    expect(BASE_CHAIN.contracts.multicall3.address.toLowerCase()).toBe(
      '0xca11bde05977b3631167028862be2a173976ca11'
    )
    expect(BASE_CHAIN.contracts.multicall3.blockCreated).toBe(1059647)
    expect(typeof BASE_CHAIN.formatters.block.format).toBe('function')
    expect(typeof BASE_CHAIN.formatters.transaction.format).toBe('function')
    expect(typeof BASE_CHAIN.formatters.transactionReceipt.format).toBe('function')
    expect(typeof BASE_CHAIN.serializers.transaction).toBe('function')
  })
})
