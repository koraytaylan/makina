import { readdir } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "./checkpoint.ts"
import { loadPlan } from "./plan.ts"
import type { Task } from "./types.ts"

/** Completion counts for non-gated tasks, combining packet status with checkpoint state. */
export interface TaskProgress {
  completed: number
  total: number
}

/** Session-owned run progress shown only during task execution or integration. */
export interface FactoryProgress extends TaskProgress {
  slug: string
  phase: "running" | "integrating"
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

/** Find the active factory run owned by a session and load its task counts. */
export async function loadFactoryProgress(
  root: string,
  sessionId: string,
): Promise<FactoryProgress | undefined> {
  const entries = await readdir(join(root, ".makina", "factory"), {
    withFileTypes: true,
  }).catch(() => [])
  const matches = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory())
      .map(async (entry): Promise<FactoryProgress | undefined> => {
        const checkpoint = await loadCheckpoint(root, entry.name)
        if (
          !checkpoint ||
          checkpoint.invokingSessionID !== sessionId ||
          (checkpoint.phase !== "running" && checkpoint.phase !== "integrating")
        ) {
          return undefined
        }
        const plan = await loadPlan(join(root, checkpoint.planDir)).catch(() => undefined)
        if (!plan) {
          return undefined
        }
        return {
          ...taskProgress(plan.tasks, checkpoint.tasks),
          slug: checkpoint.slug,
          phase: checkpoint.phase,
        }
      }),
  )
  return matches.find((progress) => progress !== undefined)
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
