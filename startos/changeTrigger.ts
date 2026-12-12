import { sdk } from './sdk'

/** The SDK's health check trigger type, as its own triggers return it. */
type Trigger = ReturnType<typeof sdk.trigger.statusTrigger>

type Subscribe = (callback: () => { cancel: boolean }) => void

/**
 * A counter bumped on every change to the subscribed files, after the first
 * report of each (onChange reports the current value first; only later calls
 * are changes). From Start9's lnd-startos #245.
 */
export function changeSignal(subscribe: Subscribe[]) {
  let version = 0
  let waiters: Array<() => void> = []
  for (const onChange of subscribe) {
    let initial = true
    onChange(() => {
      if (initial) {
        initial = false
        return { cancel: false }
      }
      version += 1
      const woken = waiters
      waiters = []
      woken.forEach((wake) => wake())
      return { cancel: false }
    })
  }
  return {
    get version() {
      return version
    },
    /** Resolves after `ms`, or as soon as the counter has moved past `seen`. */
    wait(seen: number, ms: number): Promise<void> {
      if (version !== seen) return Promise.resolve()
      return new Promise((resolve) => {
        const wake = () => {
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(() => {
          waiters = waiters.filter((w) => w !== wake)
          resolve()
        }, ms)
        waiters.push(wake)
      })
    },
  }
}

export type ChangeSignal = ReturnType<typeof changeSignal>

/**
 * `statusTrigger(ms, { starting: fastMs })`, cut short by
 * any change `signal` reports: a check that reads a settings or state file
 * shows the change at once instead of up to `ms` later.
 */
export function changeTrigger(
  signal: ChangeSignal,
  ms: number,
  fastMs: number,
): Trigger {
  return (getInput) =>
    (async function* () {
      let seen = signal.version
      while (true) {
        const { lastResult } = getInput()
        await signal.wait(
          seen,
          // A check that is waiting reports `starting` with `waiting: true`.
          !lastResult || lastResult === 'starting'
            ? fastMs
            : ms,
        )
        seen = signal.version
        yield
      }
    })()
}
