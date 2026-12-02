import type { WaveStatus, WaveTask } from "./dashboardWaveTypes.ts"
import { IN_PROGRESS_KEY, IN_REVIEW_KEY } from "./externalKeys.ts"
import { formatDuration } from "./progress.ts"
import { formatTokenTotal, type TokenTotals, totalTokens } from "./tokenUsage.ts"

const STATUS_LABELS: Record<WaveStatus, string> = {
  todo: "○ todo",
  [IN_PROGRESS_KEY]: "▶ processing",
  [IN_REVIEW_KEY]: "◇ review",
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
  let choice: "task" | "tasks"
  if (count === 1) {
    choice = "task"
  } else {
    choice = "tasks"
  }
  return `${count} ${choice}`
}

/**
 * Count every listed packet, naming how many are legacy gated packets so the
 * total reconciles with progress, which counts only runnable tasks.
 */
function taskCountWithGated(tasks: readonly Pick<WaveTask, "gated">[]): string {
  const gated = tasks.filter((task) => task.gated).length
  if (gated === 0) {
    return taskCount(tasks.length)
  }
  return `${taskCount(tasks.length)} (${gated} gated)`
}

/** A task's state word: "gated" for a legacy gated packet, otherwise its status label. */
function taskStateLabel(task: WaveTask): string {
  if (task.gated) {
    return GATED_STATUS_LABEL
  }
  return STATUS_LABELS[task.status]
}

/** `id: title`, marking a legacy gated packet so it never reads as todo work that never starts. */
function taskTitleLabel(task: WaveTask): string {
  let choice2: "" | " (gated)"
  if (task.gated) {
    choice2 = GATED_TITLE_SUFFIX
  } else {
    choice2 = ""
  }
  return `${task.id}: ${task.title}${choice2}`
}

/** `3m 12s · 120.3k tok`: whichever of elapsed time and token total are known, or "" when neither is. */
function metricsLabel(metrics: { elapsedMs?: number; tokens?: TokenTotals }): string {
  let choice3: string[]
  if (metrics.elapsedMs === undefined) {
    choice3 = []
  } else {
    choice3 = [formatDuration(metrics.elapsedMs)]
  }
  let choice4: string[]
  if (metrics.tokens && totalTokens(metrics.tokens) > 0) {
    choice4 = [formatTokenTotal(metrics.tokens)]
  } else {
    choice4 = []
  }
  return [...choice3, ...choice4].join(" · ")
}

/** Readable status in addition to color, including the host's current stage, time and token spend. */
function dashboardTaskStatus(task: WaveTask): string {
  const label = taskStateLabel(task)
  let staged: string
  if (task.stage === undefined) {
    staged = label
  } else {
    staged = `${label} (${task.stage})`
  }
  const metrics = metricsLabel(task)
  if (metrics === "") {
    return staged
  }
  return `${staged} · ${metrics}`
}

/** Chart status never includes variable-length stages; the task label already carries those. */
function chartTaskStatus(task: WaveTask): string {
  return taskStateLabel(task).padEnd(TASK_STATUS_WIDTH)
}

export {
  chartTaskStatus,
  dashboardTaskStatus,
  metricsLabel,
  TASK_STATUS_WIDTH,
  taskCountWithGated,
  taskStateLabel,
  taskTitleLabel,
}
