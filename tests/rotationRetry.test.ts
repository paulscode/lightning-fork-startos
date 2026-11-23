// The bound on restarts that retry an unconfirmed rotation.
//   npx tsx --test tests/rotationRetry.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rotationRetry } from '../startos/rotationRetry'

test('restarts 3 times in a row, then carries on and tells the user once', () => {
  let prev = 0
  const seen = []
  for (let start = 1; start <= 6; start++) {
    const r = rotationRetry(true, prev, 3)
    seen.push([r.restart, r.notify])
    prev = r.tries
  }
  assert.deepEqual(seen, [
    [true, false],
    [true, false],
    [true, false],
    [false, true],
    [false, false],
    [false, false],
  ])
})

test('a confirmed rotation, or none, resets the count', () => {
  assert.deepEqual(rotationRetry(false, 5, 3), {
    tries: 0,
    restart: false,
    notify: false,
  })
})
