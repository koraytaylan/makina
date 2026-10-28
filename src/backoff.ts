/**
 * Doubling retry delays with one ceiling, shared by the role prompt retries and the Claude mod's
 * poll retries. Pure, so the mod's loader can import it.
 */

/**
 * Ceiling for one retry delay. Doubling stops here so a large configured retry count neither
 * stalls a task for minutes before re-observing a turn that may already have finished nor
 * overflows `setTimeout` into an immediate retry.
 */
export const RETRY_BACKOFF_CEILING_MS = 30_000

/** Delay before retry `attempt` (1-based): `baseMs` doubled per prior retry, capped at RETRY_BACKOFF_CEILING_MS. */
export function doublingBackoffMs(baseMs: number, attempt: number): number {
  return Math.min(baseMs * 2 ** (attempt - 1), RETRY_BACKOFF_CEILING_MS)
}
