import type { healthFns } from '@start9labs/start-sdk'
import { i18n } from './i18n'

type Result = healthFns.HealthCheckResult

/**
 * How long one run of a health check may take before it is treated as
 * unanswered. The longest legitimate run is sync-progress when the Bitcoin
 * node serves headers but not blocks: lncli getinfo (25 s), then the block
 * probe (getbestblock and getblock, capped at 120 s together), then a
 * notification. Three minutes covers that with room to spare, so it only runs
 * out on a call that is not coming back. It is not a limit on LND: nothing is
 * killed, and LND's own shutdown keeps its separate timeout.
 */
export const CHECK_TIMEOUT_MS = 180_000

/**
 * How many runs in a row may go unanswered while the check keeps showing its
 * last real result. Anything but `success` pauses every daemon that
 * `requires` the check, so one slow answer must not stop them; a check
 * that stays unanswered must still say so.
 */
export const STALE_REPEATS = 2

/**
 * Wrap a health check's `fn` so a run that never returns cannot wedge it.
 *
 * Why this exists: start-sdk 2's `HealthDaemon.runHealthCheckLoop` awaited
 * `fn()` with no limit and only looked at its abort signal once `fn()`
 * returned. When a service stopped, `Daemons` termed entries one by one in
 * dependency order, every check before the daemon it requires, and each term
 * waited for that loop to end. So one `fn()` that never returned froze its
 * check at "Starting" for the life of the service, and then blocked every
 * stop, update and restart before the daemon it requires was ever signalled.
 * In Bitcoin Knots (BLAKE2b) Companion that left the node running while an
 * update sat at "Installing 80%" and the OS Restart hung
 * (knots-blake2b-startos#4). SDK 5 no longer waits for a run in flight when
 * the service stops (it aborts the signal it handed `fn` and discards the
 * result), but it still awaits each run before starting the next, so a run
 * that never returns still freezes its check for as long as the service runs.
 * It can happen even though `SubContainer.exec` has a 30 s timeout of its
 * own: that timer is armed only after `exec` has waited, without a limit, for
 * its file mounts to sync.
 *
 * At most one run is outstanding. If the previous one is still pending when
 * the check fires again, this waits on that run again rather than starting
 * another, so a call that never returns costs one pending promise, not one a
 * minute. A run that finishes after it was given up on keeps its result for
 * the next call, which returns it rather than starting over, so a check that
 * always takes a little longer than the bound still reports.
 */
export function bounded(
  fn: (signal?: AbortSignal) => Result | Promise<Result>,
  onTimeout: () => Result,
  ms: number = CHECK_TIMEOUT_MS,
): (signal?: AbortSignal) => Promise<Result> {
  let inFlight: Promise<Result> | null = null
  // The signal of the run in flight. SDK 5 hands each run the signal of the
  // check's session, aborted when the check stops; it goes to the run this
  // call starts, so a stop kills a wedged command rather than leaving it.
  let inFlightSignal: AbortSignal | undefined
  let abandoned: Promise<Result> | null = null
  let late: Result | null = null
  let last: Result | null = null
  let misses = 0

  return async (signal?: AbortSignal) => {
    // A run from a session that has stopped was killed with it, or is about
    // to be: a new session starts its own rather than waiting on that one.
    if (inFlight && inFlightSignal?.aborted && !signal?.aborted) {
      inFlight = abandoned = late = null
    }
    if (!inFlight && late) {
      const res = late
      late = null
      misses = 0
      last = res
      return res
    }
    if (!inFlight) {
      const run = Promise.resolve()
        .then(() => fn(signal))
        .finally(() => {
          if (inFlight === run) inFlight = null
        })
      inFlight = run
      inFlightSignal = signal
      run.then(
        (res) => {
          if (abandoned === run) late = res
        },
        () => {},
      )
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    const timedOut = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), ms)
    })
    const current = inFlight
    try {
      // The race also handles the run, so if it is abandoned here and rejects
      // later there is no unhandled rejection to take down the runtime.
      const res = await Promise.race([current, timedOut])
      if (res !== null) {
        // Answered here, so it is not kept for the next call as well.
        if (abandoned === current) abandoned = late = null
        misses = 0
        last = res
        return res
      }
    } catch (e) {
      // A thrown fn is the SDK's to report, exactly as before.
      misses = 0
      last = null
      throw e
    } finally {
      clearTimeout(timer)
    }

    abandoned = current
    misses += 1
    console.warn(
      `health check run unanswered after ${ms / 1000}s (${misses} in a row)`,
    )
    if (last && misses <= STALE_REPEATS) return last
    return onTimeout()
  }
}

// What a health check shows when a run of it has not finished in time:
// starting, never failure, so a slow answer does not read as a fault. The
// check shows its result again once that run finishes.
export const unanswered = () => ({
  result: 'starting' as const,
  message: i18n('This check has not finished after 3 minutes'),
})
