import { join } from "node:path"
import { factoryStateSlugs, loadCheckpoint } from "./checkpoint.ts"
import { compareCodeUnits } from "./compare.ts"
import {
  LIVE_RUN_STATES,
  observeRunState,
  type RunState,
  readPlanTasks,
  runElapsedMs,
  runReason,
  runTokens,
  type TaskCompletionCounts,
  taskCompletionCounts,
} from "./dashboard.ts"
import { type FactoryActivity, readFactoryActivity } from "./progress.ts"
import type { TokenTotals } from "./tokenUsage.ts"
import type { Checkpoint } from "./types.ts"

/** Most recent session-owned local run, including terminal and interrupted state. */
export interface FactoryProgressSnapshot extends TaskCompletionCounts {
  slug: string
  phase: RunState
  /** Last stop or failure cause, or why the run lock could not be verified. */
  reason?: string
  /**
   * Why plan documents or packets could not be read, in any phase: the counts
   * then come from a partly unreadable record, which must never look healthy.
   */
  readError?: string
  /** Current host-only work, when a live run is doing something observable. */
  activity?: FactoryActivity
  /** Wall-clock time since the run first started, frozen at its last save once it is no longer live. */
  elapsedMs?: number
  /** Tokens the run's roles have spent, once any turn reported usage. */
  tokens?: TokenTotals
}

/**
 * Select the newest session-owned checkpoint deterministically and verify local
 * run liveness. Tasks are read tolerantly for display, so a plan that stops
 * validating mid-run still reports progress instead of hiding the footer. A
 * checkpoint that cannot be read rejects the read, since only a missing one is
 * absent.
 */
export async function loadFactoryProgress(
  root: string,
  sessionId: string,
): Promise<FactoryProgressSnapshot | undefined> {
  // Every checkpoint is read, and an unreadable one rejects the whole read: its owner is unknown, so
  // an older run must never be shown in its place.
  const checkpoints = await Promise.all(
    (await factoryStateSlugs(root)).map((slug) => loadCheckpoint(root, slug)),
  )
  const [checkpoint] = checkpoints
    .filter((value): value is Checkpoint => value?.invokingSessionID === sessionId)
    .sort(
      (left, right) =>
        right.startedAt - left.startedAt ||
        right.updatedAt - left.updatedAt ||
        compareCodeUnits(right.slug, left.slug),
    )
  if (!checkpoint) {
    return undefined
  }
  const [{ tasks, readError }, observed] = await Promise.all([
    readPlanTasks(join(root, checkpoint.planDir)),
    observeRunState(root, checkpoint.slug, checkpoint),
  ])
  const phase = observed.state
  let choice: FactoryActivity | undefined
  if (LIVE_RUN_STATES.has(phase)) {
    choice = await readFactoryActivity(root, checkpoint.slug)
  } else {
    choice = undefined
  }
  const activity = choice
  // An unreadable packet is never silent, but it is reported on its own rather than
  // folded into the run cause, so a live run never resurfaces a stale stop reason.
  const reason = runReason(observed.lockError, checkpoint)
  const tokens = runTokens(checkpoint)
  let liveEndedAt = checkpoint.updatedAt
  if (LIVE_RUN_STATES.has(phase)) {
    liveEndedAt = Date.now()
  }
  return {
    ...taskCompletionCounts(tasks, checkpoint.tasks),
    slug: checkpoint.slug,
    phase,
    ...(reason !== undefined && { reason }),
    ...(readError !== undefined && { readError }),
    ...(activity && { activity }),
    elapsedMs: runElapsedMs(checkpoint, liveEndedAt),
    ...(tokens && { tokens }),
  }
}

/** Render a fixed-width bar and counts, clamping completion to the non-negative total. */
export function renderProgress(progress: TaskCompletionCounts, width = 10): string {
  const total = Math.max(0, progress.total)
  const completed = Math.min(total, Math.max(0, progress.completed))
  let filled = 0
  if (total > 0) {
    filled = Math.floor((completed / total) * width)
  }
  return `${"█".repeat(filled)}${"░".repeat(width - filled)} ${completed}/${total}`
}
