import { readdir } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint, stopRequested } from "./checkpoint.ts"
import { lockIsLive } from "./dashboard.ts"
import { loadPlan } from "./plan.ts"
import { type FactoryActivity, readFactoryActivity } from "./progress.ts"
import type { Checkpoint, Task } from "./types.ts"

/** Completion counts for non-gated tasks, combining packet status with checkpoint state. */
export interface TaskProgress {
  completed: number
  total: number
}

/** Most recent session-owned local run, including terminal and interrupted state. */
export interface FactoryProgress extends TaskProgress {
  slug: string
  phase: Exclude<Checkpoint["phase"], "registered"> | "interrupted"
  /** Last stop or failure cause, so a terminal footer names what happened. */
  reason?: string
  /** Current host-only work, when a live run is doing something observable. */
  activity?: FactoryActivity
}

/** Count runnable tasks complete, including landed work from an earlier run. */
export function taskProgress(
  tasks: Pick<Task, "id" | "gated" | "status">[],
  checkpointTasks: Record<string, { stage: string } | undefined>,
): TaskProgress {
  const runnable = tasks.filter((task) => !task.gated)
  return {
    completed: runnable.filter(
      (task) => task.status === "done" || checkpointTasks[task.id]?.stage === "done",
    ).length,
    total: runnable.length,
  }
}

async function progressPhase(
  root: string,
  checkpoint: Checkpoint,
): Promise<FactoryProgress["phase"]> {
  if (await lockIsLive(root, checkpoint.slug, checkpoint)) {
    if (checkpoint.phase === "stopping" || (await stopRequested(root, checkpoint.slug))) {
      return "stopping"
    }
    return checkpoint.phase === "integrating" ? "integrating" : "running"
  }
  if (
    checkpoint.phase === "stopped" ||
    checkpoint.phase === "failed" ||
    checkpoint.phase === "landed"
  ) {
    return checkpoint.phase
  }
  return "interrupted"
}

/** Select the newest session-owned checkpoint deterministically and verify local run liveness. */
export async function loadFactoryProgress(
  root: string,
  sessionId: string,
): Promise<FactoryProgress | undefined> {
  const entries = await readdir(join(root, ".makina", "factory"), {
    withFileTypes: true,
  }).catch(() => [])
  const checkpoints = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => loadCheckpoint(root, entry.name).catch(() => undefined)),
  )
  const checkpoint = checkpoints
    .filter((value): value is Checkpoint => value?.invokingSessionID === sessionId)
    .sort(
      (left, right) =>
        right.startedAt - left.startedAt ||
        right.updatedAt - left.updatedAt ||
        right.slug.localeCompare(left.slug),
    )[0]
  if (!checkpoint) return undefined
  const plan = await loadPlan(join(root, checkpoint.planDir)).catch(() => undefined)
  if (!plan) return undefined
  const phase = await progressPhase(root, checkpoint)
  const activity = ["running", "integrating"].includes(phase)
    ? await readFactoryActivity(root, checkpoint.slug)
    : undefined
  return {
    ...taskProgress(plan.tasks, checkpoint.tasks),
    slug: checkpoint.slug,
    phase,
    reason: checkpoint.stopReason ?? checkpoint.failureReason,
    ...(activity ? { activity } : {}),
  }
}

/** Render a fixed-width bar and task counts, clamping completion to the non-negative total. */
export function renderTaskProgress(progress: TaskProgress, width = 10): string {
  const total = Math.max(0, progress.total)
  const completed = Math.min(total, Math.max(0, progress.completed))
  let filled = 0
  if (total > 0) {
    filled = Math.floor((completed / total) * width)
  }
  return `${"█".repeat(filled)}${"░".repeat(width - filled)} ${completed}/${total} tasks`
}
