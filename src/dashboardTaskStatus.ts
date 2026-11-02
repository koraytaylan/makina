import type { WaveStatus, WaveTask } from "./dashboardWaves.ts"
import { formatDuration } from "./progress.ts"
import { formatTokenTotal, type TokenTotals, totalTokens } from "./tokenUsage.ts"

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
const TASK_STATUS_WIDTH =
  Math.max(...[...Object.values(STATUS_LABELS), GATED_STATUS_LABEL].map((label) => label.length)) +
  1

/** Singular-aware count helper behind {@link taskCountWithGated}. */
function taskCount(count: number): string {
  return `${count} ${count === 1 ? "task" : "tasks"}`
}

/**
 * Count every listed packet, naming how many are legacy gated packets so the
 * total reconciles with progress, which counts only runnable tasks.
 */
function taskCountWithGated(tasks: readonly Pick<WaveTask, "gated">[]): string {
  const gated = tasks.filter((task) => task.gated).length
  return gated === 0 ? taskCount(tasks.length) : `${taskCount(tasks.length)} (${gated} gated)`
}

/** A task's state word: "gated" for a legacy gated packet, otherwise its status label. */
function taskStateLabel(task: WaveTask): string {
  return task.gated ? GATED_STATUS_LABEL : STATUS_LABELS[task.status]
}

/** `id: title`, marking a legacy gated packet so it never reads as todo work that never starts. */
function taskTitleLabel(task: WaveTask): string {
  return `${task.id}: ${task.title}${task.gated ? GATED_TITLE_SUFFIX : ""}`
}

/** `3m 12s · 120.3k tok`: whichever of elapsed time and token total are known, or "" when neither is. */
function metricsLabel(metrics: { elapsedMs?: number; tokens?: TokenTotals }): string {
  return [
    ...(metrics.elapsedMs === undefined ? [] : [formatDuration(metrics.elapsedMs)]),
    ...(metrics.tokens && totalTokens(metrics.tokens) > 0
      ? [formatTokenTotal(metrics.tokens)]
      : []),
  ].join(" · ")
}

/** Readable status in addition to color, including the host's current stage, time and token spend. */
function dashboardTaskStatus(task: WaveTask): string {
  const label = taskStateLabel(task)
  const staged = task.stage === undefined ? label : `${label} (${task.stage})`
  const metrics = metricsLabel(task)
  return metrics === "" ? staged : `${staged} · ${metrics}`
}

/** Chart status never includes variable-length stages; the task label already carries those. */
function chartTaskStatus(task: WaveTask): string {
  return taskStateLabel(task).padEnd(TASK_STATUS_WIDTH)
}

export {
  TASK_STATUS_WIDTH,
  taskCountWithGated,
  taskStateLabel,
  taskTitleLabel,
  metricsLabel,
  dashboardTaskStatus,
  chartTaskStatus,
}
