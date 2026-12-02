/**
 * The blockers a repaired run would still stop on at resume. Repair is accepted only when none
 * remains: a failed task whose retry is refused, or an unfinished task whose plan-amendment budget
 * is spent. A repair whose original blockers replayed clean has fixed the failures it replayed, so
 * those failures' retry history restarts before the check. A failed task that waits for unlanded
 * work is retried only on a tree that carries that work, which no failure of it judged, so its
 * retry history refuses nothing here and restarts when the retry is claimed.
 */
import { loadCheckpoint, saveCheckpoint } from "./checkpoint.ts"
import type { Checkpoint, TaskCheckpoint } from "./checkpointTypes.ts"
import { loadPlan } from "./plan.ts"
import { awaitedDependencies } from "./planBlockerReplay.ts"
import { planDirPath } from "./planPaths.ts"
import { forEachSequentially } from "./sequential.ts"
import { retryRefusal } from "./taskRetryHistory.ts"
import type { Plan } from "./types.ts"

/** The blockers a resume of the checkpoint would be refused on, one per task. */
function resumeBlockers(checkpoint: Checkpoint, plan: Plan, taskAmendments: number): string[] {
  const blockers: string[] = []
  for (const [id, tstate] of Object.entries(checkpoint.tasks)) {
    const task = plan.tasks.find((candidate) => candidate.id === id)
    const deferred = task !== undefined && awaitedDependencies(plan, checkpoint, task).length > 0
    const blocker = taskResumeBlocker(tstate, deferred, taskAmendments)
    if (blocker !== undefined) {
      blockers.push(`${id}: ${blocker}`)
    }
  }
  return blockers
}

/** The reason a resume would refuse one unfinished task, or undefined when it would not. */
function taskResumeBlocker(
  tstate: TaskCheckpoint,
  deferred: boolean,
  taskAmendments: number,
): string | undefined {
  if (tstate.stage === "done") {
    return undefined
  }
  if (tstate.stage === "failed" && !deferred && retryRefusal(tstate) !== undefined) {
    return retryRefusal(tstate)
  }
  if ((tstate.amendmentAttempts ?? 0) >= taskAmendments) {
    return "its plan-amendment budget is spent"
  }
  return undefined
}

/**
 * Restart the retry history of every failed task whose original blocker replayed clean. A task that
 * still waits for unlanded work is deferred rather than replayed, so its history stands. Returns
 * whether anything changed.
 */
function clearReplayedFailures(checkpoint: Checkpoint, plan: Plan): boolean {
  let cleared = false
  for (const [id, tstate] of Object.entries(checkpoint.tasks)) {
    const task = plan.tasks.find((candidate) => candidate.id === id)
    const replayed =
      task !== undefined &&
      tstate.stage === "failed" &&
      awaitedDependencies(plan, checkpoint, task).length === 0
    if (replayed && (tstate.retryFailures?.length ?? 0) > 0) {
      tstate.retryFailures = []
      cleared = true
    }
  }
  return cleared
}

/**
 * Clear the replayed failures of each repaired run and return every blocker that remains,
 * prefixed by its plan slug. An empty result means a resume would not stop on the repaired blockers.
 */
async function repairResumeBlockers(
  root: string,
  slugs: readonly string[],
  taskAmendments: number,
): Promise<string[]> {
  const remaining: string[] = []
  await forEachSequentially(slugs, async (slug) => {
    const checkpoint = await loadCheckpoint(root, slug)
    if (checkpoint === undefined) {
      return
    }
    const plan = await loadPlan(planDirPath(root, slug))
    if (clearReplayedFailures(checkpoint, plan)) {
      await saveCheckpoint(root, checkpoint)
    }
    for (const blocker of resumeBlockers(checkpoint, plan, taskAmendments)) {
      remaining.push(`${slug} ${blocker}`)
    }
  })
  return remaining
}

export { clearReplayedFailures, repairResumeBlockers, resumeBlockers }
