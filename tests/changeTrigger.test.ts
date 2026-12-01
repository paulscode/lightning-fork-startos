// The channel-backup checks' trigger, woken by a change to their files.
//   npx tsx --test tests/changeTrigger.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { changeSignal, changeTrigger } from '../startos/changeTrigger'

// A file's onChange: reports the current value at once, then each change.
function fakeFile() {
  const callbacks: Array<() => { cancel: boolean }> = []
  return {
    subscribe: (cb: () => { cancel: boolean }) => {
      callbacks.push(cb)
      cb()
    },
    change: () => callbacks.forEach((cb) => cb()),
  }
}

const elapsed = async (p: Promise<unknown>) => {
  const t0 = Date.now()
  await p
  return Date.now() - t0
}

test('the first report of each file is not a change', () => {
  const a = fakeFile()
  const b = fakeFile()
  const signal = changeSignal([a.subscribe, b.subscribe])
  assert.equal(signal.version, 0)
  b.change()
  assert.equal(signal.version, 1)
})

test('a change wakes the check at once; otherwise it waits the interval', async () => {
  const file = fakeFile()
  const signal = changeSignal([file.subscribe])
  let last: 'success' | 'starting' | undefined = 'success'
  const it = changeTrigger(signal, 400, 40)(() => ({ lastResult: last }))

  // No change: the long interval.
  assert.ok((await elapsed(it.next())) >= 380)

  // A change partway through cuts it short.
  setTimeout(() => file.change(), 30)
  assert.ok((await elapsed(it.next())) < 200)

  // While starting, the short interval.
  last = 'starting'
  const t = await elapsed(it.next())
  assert.ok(t >= 30 && t < 200, `waited ${t} ms`)
})

test('a change between runs is not lost', async () => {
  const file = fakeFile()
  const signal = changeSignal([file.subscribe])
  const it = changeTrigger(signal, 400, 40)(() => ({ lastResult: 'success' }))
  await it.next() // first yield, after the interval
  file.change() // while the check runs
  assert.ok((await elapsed(it.next())) < 100)
})
