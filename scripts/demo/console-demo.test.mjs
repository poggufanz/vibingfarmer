import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseWhaleReason } from './console-demo.mjs'

test('parseWhaleReason defaults only when the argument is omitted', () => {
  assert.equal(parseWhaleReason(undefined), 2)
  assert.equal(parseWhaleReason('1'), 1)
  assert.equal(parseWhaleReason('2'), 2)
  assert.equal(parseWhaleReason('3'), 3)
})

test('parseWhaleReason rejects invalid and zero reasons instead of defaulting to 2', () => {
  for (const arg of ['abc', '0', '4', '2.5', '', '02']) {
    assert.throws(() => parseWhaleReason(arg), /unknown reason/)
  }
})
