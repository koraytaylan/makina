/**
 * Doubling retry delays with a ceiling, shared by the role prompt retries and the mod's
 * poll retries. Pure, so the mod's loader can import it.
 */

/**
 * Ceiling for one retry delay. Doubling stops here so a large configured retry count neither
 * stalls a task for minutes before re-observing a turn that may already have finished nor
 * overflows `setTimeout` into an immediate retry.
 */
export const RETRY_BACKOFF_CEILING_MS = 30_000

/** Delay before retry `attempt` (1-based): `baseMs` doubled per prior retry, up to the ceiling. */
export function doublingBackoffMs(
  baseMs: number,
  attempt: number,
  ceiling = RETRY_BACKOFF_CEILING_MS,
): number {
  return Math.min(baseMs * 2 ** (attempt - 1), ceiling)
}

/** Retry a failed tracker lookup or close after one minute, doubling up to ten minutes. */
export const TRACKER_RETRY_MS = 60_000
export const MAX_TRACKER_RETRY_MS = 600_000

export function trackerBackoffMs(failures: number): number {
  return doublingBackoffMs(TRACKER_RETRY_MS, failures, MAX_TRACKER_RETRY_MS)
}
