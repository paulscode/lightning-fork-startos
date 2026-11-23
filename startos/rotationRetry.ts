/**
 * The bound on restarts that retry an unconfirmed macaroon root key rotation.
 * `prev` is the count of starts in a row whose rotation went unconfirmed.
 * Retried by restarting up to `max` times in a row; the start after that
 * carries on, with the request left armed for the next start, and is the one
 * that tells the user. A confirmed rotation, or none, resets the count.
 */
export function rotationRetry(
  unconfirmed: boolean,
  prev: number,
  max: number,
): { tries: number; restart: boolean; notify: boolean } {
  if (!unconfirmed) return { tries: 0, restart: false, notify: false }
  const tries = prev + 1
  return { tries, restart: tries <= max, notify: tries === max + 1 }
}
