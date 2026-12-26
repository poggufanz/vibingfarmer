import { beforeEach, describe, expect, it } from 'vitest'
import { loadAllMemory, writeMemory } from '../memory.js'

describe('memory store', () => {
  let raw

  beforeEach(() => {
    raw = null
    globalThis.localStorage = {
      getItem: () => raw,
      setItem: (_key, value) => {
        raw = value
      },
      removeItem: () => {
        raw = null
      },
    }
  })

  it.each(['null', '[]', '5', '"text"', 'true'])(
    'treats stored non-object JSON %s as empty memory',
    (stored) => {
      raw = stored
      expect(loadAllMemory()).toEqual({})
      expect(() =>
        writeMemory('agent-1', 's1', 'vault-1', [{ step: 'deposit', status: 'success' }])
      ).not.toThrow()
      expect(JSON.parse(raw)['agent-1'].entries).toHaveLength(1)
    }
  )

  it('never throws when localStorage.setItem fails', () => {
    globalThis.localStorage.setItem = () => {
      throw new Error('QuotaExceededError')
    }
    expect(() =>
      writeMemory('agent-1', 's1', 'vault-1', [{ step: 'deposit', status: 'success' }])
    ).not.toThrow()
  })
})
