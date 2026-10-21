import { join } from "node:path"
import { factoryStateSlugs, loadCheckpoint } from "./checkpoint.ts"
import { compareCodeUnits } from "./compare.ts"
import {
  observeRunState,
  type RunState,
  readPlanTasks,
  runReason,
  type TaskCompletionCounts,
  taskCompletionCounts,
} from "./dashboard.ts"
import { type FactoryActivity, readFactoryActivity } from "./progress.ts"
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
}

/** Phases in which the run is known to be doing host work worth reporting. */
const ACTIVE_PHASES: ReadonlySet<RunState> = new Set(["running", "integrating"])

/**
 * Select the newest session-owned checkpoint deterministically and verify local
 * run liveness. Tasks are read tolerantly for display, so a plan that stops
 * validating mid-run still reports progress instead of hiding the footer.
 */
export async function loadFactoryProgress(
  root: string,
  sessionId: string,
): Promise<FactoryProgressSnapshot | undefined> {
  const checkpoints = await Promise.all(
    (await factoryStateSlugs(root).catch(() => [])).map((slug) =>
      loadCheckpoint(root, slug).catch(() => undefined),
    ),
  )
  const checkpoint = checkpoints
    .filter((value): value is Checkpoint => value?.invokingSessionID === sessionId)
    .sort(
      (left, right) =>
        right.startedAt - left.startedAt ||
        right.updatedAt - left.updatedAt ||
        compareCodeUnits(right.slug, left.slug),
    )[0]
  if (!checkpoint) return undefined
  const [{ tasks, readError }, observed] = await Promise.all([
    readPlanTasks(join(root, checkpoint.planDir)),
    observeRunState(root, checkpoint.slug, checkpoint),
  ])
  const phase = observed.state
  const activity = ACTIVE_PHASES.has(phase)
    ? await readFactoryActivity(root, checkpoint.slug)
    : undefined
  // An unreadable packet is never silent, but it is reported on its own rather than
  // folded into the run cause, so a live run never resurfaces a stale stop reason.
  const reason = runReason(observed.lockError, checkpoint)
  return {
    ...taskCompletionCounts(tasks, checkpoint.tasks),
    slug: checkpoint.slug,
    phase,
    ...(reason === undefined ? {} : { reason }),
    ...(readError === undefined ? {} : { readError }),
    ...(activity ? { activity } : {}),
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
