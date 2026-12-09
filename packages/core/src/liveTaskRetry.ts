/**
 * A person's retry of one failed task inside its live run: the run's task pool registers how it takes a
 * failed task back for as long as it can still run one, so a retry need not wait for the run to end.
 * The registry is process-wide, since the command that asks runs in the process that hosts the run.
 */
import { backgroundRunKey } from "./backgroundRun.ts"
import { canonicalPath } from "./fsCanonicalPath.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"

/**
 * What a retry came to: the task was queued again with a fresh budget; the run knows no such task; the
 * task has not failed in this run (it is queued, running or landed); no live task pool can take it,
 * since the run is stopping, past its task stage or not running; or the run refused it and stays as
 * it was, with the refusal a person reads.
 */
type LiveTaskRetryOutcome =
  | "retried"
  | "unknown-task"
  | "not-failed"
  | "not-live"
  | { refused: string }

/** How a live task pool takes one failed task back. */
type LiveTaskRetry = (taskId: string) => Promise<LiveTaskRetryOutcome>

/** Registry name of the live task pools' retries, kept across a plugin reload. */
const LIVE_TASK_RETRIES_REGISTRY_NAME = "liveTaskRetries"

function liveTaskRetries(): Map<string, LiveTaskRetry> {
  return reloadSafeRegistry(LIVE_TASK_RETRIES_REGISTRY_NAME, () => new Map<string, LiveTaskRetry>())
}

/** One run's key: the checkout's real path, so a symlinked spelling of it finds the same run. */
async function liveTaskRetryKey(root: string, slug: string): Promise<string> {
  return backgroundRunKey(await canonicalPath(root), slug)
}

/**
 * Registers a live task pool's retry for its run.
 * @returns Its removal, which leaves a later pool's registration of the same run in place.
 */
async function registerLiveTaskRetry(
  root: string,
  slug: string,
  retry: LiveTaskRetry,
): Promise<() => void> {
  const key = await liveTaskRetryKey(root, slug)
  const retries = liveTaskRetries()
  retries.set(key, retry)
  return () => {
    if (retries.get(key) === retry) {
      retries.delete(key)
    }
  }
}

/** Asks the live task pool of the plan's run to take a failed task back; `not-live` when none is registered. */
async function retryLiveTask(
  root: string,
  slug: string,
  taskId: string,
): Promise<LiveTaskRetryOutcome> {
  const retry = liveTaskRetries().get(await liveTaskRetryKey(root, slug))
  if (retry === undefined) {
    return "not-live"
  }
  return await retry(taskId)
}

export type { LiveTaskRetry, LiveTaskRetryOutcome }
export { registerLiveTaskRetry, retryLiveTask }
