import type { WaveStatus, WaveTask } from "./dashboardWaves.ts"

const STATUS_LABELS: Record<WaveStatus, string> = {
  todo: "○ todo",
  in_progress: "▶ processing",
  in_review: "◇ review",
  done: "✓ done",
  failed: "✗ failed",
  unknown: "? unknown",
}

/** Status of a legacy gated packet: part of the approved record, but never run or counted. */
const GATED_STATUS_LABEL = "⊘ gated"
const GATED_TITLE_SUFFIX = " (gated)"

/** Fixed chart column reserved before task labels, independent of task state. */
export const TASK_STATUS_WIDTH =
  Math.max(...[...Object.values(STATUS_LABELS), GATED_STATUS_LABEL].map((label) => label.length)) +
  1

/** Readable status word with its glyph, the one status vocabulary shared by every surface. */
export function taskStatusLabel(status: WaveStatus): string {
  return STATUS_LABELS[status]
}

/** Singular-aware task count used by every sidebar, timeline and detail label. */
export function taskCount(count: number): string {
  return `${count} ${count === 1 ? "task" : "tasks"}`
}

/**
 * Count every listed packet, naming how many are legacy gated packets so the
 * total reconciles with progress, which counts only runnable tasks.
 */
export function taskCountWithGated(tasks: readonly Pick<WaveTask, "gated">[]): string {
  const gated = tasks.filter((task) => task.gated).length
  return gated === 0 ? taskCount(tasks.length) : `${taskCount(tasks.length)} (${gated} gated)`
}

/** A task's state word: "gated" for a legacy gated packet, otherwise its status label. */
export function taskStateLabel(task: WaveTask): string {
  return task.gated ? GATED_STATUS_LABEL : STATUS_LABELS[task.status]
}

/** `id: title`, marking a legacy gated packet so it never reads as todo work that never starts. */
export function taskTitleLabel(task: WaveTask): string {
  return `${task.id}: ${task.title}${task.gated ? GATED_TITLE_SUFFIX : ""}`
}

/** Readable status in addition to color, including the host's current execution stage. */
export function dashboardTaskStatus(task: WaveTask): string {
  const label = taskStateLabel(task)
  return task.stage === undefined ? label : `${label} (${task.stage})`
}

/** Chart status never includes variable-length stages; the task label already carries those. */
export function chartTaskStatus(task: WaveTask): string {
  return taskStateLabel(task).padEnd(TASK_STATUS_WIDTH)
}
