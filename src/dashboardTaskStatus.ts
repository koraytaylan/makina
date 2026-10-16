import type { WaveStatus, WaveTask } from "./dashboardWaves.ts"

const STATUS_LABELS: Record<WaveStatus, string> = {
  todo: "○ todo",
  in_progress: "▶ processing",
  in_review: "◇ review",
  done: "✓ done",
  failed: "✗ failed",
  unknown: "? unknown",
}

/** Fixed chart column reserved before task labels, independent of task state. */
export const TASK_STATUS_WIDTH =
  Math.max(...Object.values(STATUS_LABELS).map((label) => label.length)) + 1

/** Readable status in addition to color, including the host's current execution stage. */
export function dashboardTaskStatus(task: WaveTask): string {
  const label = STATUS_LABELS[task.status]
  return task.stage === undefined ? label : `${label} (${task.stage})`
}

/** Chart status never includes variable-length stages; the task label already carries those. */
export function chartTaskStatus(task: WaveTask): string {
  return STATUS_LABELS[task.status].padEnd(TASK_STATUS_WIDTH)
}
