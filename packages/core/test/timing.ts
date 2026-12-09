/** How long {@link within} waits by default before failing the awaiting test. */
const WITHIN_TIMEOUT_MS = 5000

/** Bound on a wait for a step that runs real Git or file work first: below the suite's 20 s per-test limit, so a hang is named. */
export const STEP_WAIT_MS = 15_000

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

/** A bounded polling budget: at most `attempts` sleeps of `intervalMs` each. */
export interface PollBudget {
  attempts: number
  intervalMs: number
}

/**
 * Poll `condition` until it holds or the budget is spent, resolving with its final value so
 * a caller can fail on a background outcome that never arrives instead of hanging.
 */
export async function pollUntil(
  condition: () => boolean | Promise<boolean>,
  { attempts, intervalMs }: PollBudget,
): Promise<boolean> {
  const held = await condition()
  if (held || attempts <= 0) {
    return held
  }
  await Bun.sleep(intervalMs)
  return pollUntil(condition, { attempts: attempts - 1, intervalMs })
}

/**
 * Whether `work` has settled once `waitMs` has elapsed, read after the background steps had a chance to run.
 */
export async function settled(work: Promise<unknown>, waitMs: number): Promise<boolean> {
  let done = false
  work.then(
    () => {
      done = true
    },
    () => {
      done = true
    },
  )
  await Bun.sleep(waitMs)
  return done
}
