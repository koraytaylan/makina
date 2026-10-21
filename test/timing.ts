/** How long {@link within} waits by default before failing the awaiting test. */
const WITHIN_TIMEOUT_MS = 5000

/**
 * Settle with `promise`, or reject naming `label` once `timeoutMs` elapses first, so a
 * hung outcome fails the test instead of stalling it; the timer is cleared either way.
 */
export function within<T>(
  promise: Promise<T>,
  label: string,
  timeoutMs = WITHIN_TIMEOUT_MS,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}
