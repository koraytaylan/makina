/**
 * The live run view both hosts draw: the status a run's task holds, the groups those
 * statuses are listed in, the mark and label each carries, and the arithmetic of the
 * tally, the progress bar and the stage track. The vocabulary and the arithmetic are
 * the same in both hosts, so a task reads the same in either; the colors are each
 * host's own theme, so a host maps a status or a stage to its own color.
 */

import { IN_PROGRESS_KEY, IN_REVIEW_KEY } from "./externalKeys.ts"
import { TASK_STATUSES } from "./types.ts"

/** Every status a run's task holds: the canonical ones, plus an unknown and a stopped one. */
const RUN_TASK_STATUSES = [...TASK_STATUSES, "unknown", "stopped"] as const

/** One task's status in a run view. */
type RunTaskStatus = (typeof RUN_TASK_STATUSES)[number]

/** The mark and the label a status is drawn with, the same in every host's run view. */
interface RunTaskMark {
  readonly icon: string
  readonly label: string
}

/** The mark and label of each status. */
const RUN_TASK_MARKS: Readonly<Record<RunTaskStatus, RunTaskMark>> = {
  [IN_PROGRESS_KEY]: { icon: "●", label: "running" },
  [IN_REVIEW_KEY]: { icon: "◆", label: "in review" },
  failed: { icon: "✗", label: "failed" },
  todo: { icon: "○", label: "to do" },
  unknown: { icon: "?", label: "unknown" },
  done: { icon: "✓", label: "done" },
  stopped: { icon: "⏸", label: "stopped" },
}

/** How a group's rows are drawn: a card for the work under way, a dim row for what waits, a row for what is done. */
type RunTaskRowKind = "card" | "waiting" | "finished"

/** One group of a run's tasks: its heading, the kind of row it draws, and the statuses it holds. */
interface RunTaskGroup {
  readonly title: string
  readonly row: RunTaskRowKind
  readonly statuses: readonly RunTaskStatus[]
}

/**
 * The groups a run's tasks are listed in, in the order they are listed. Only the work
 * under way is drawn as a card; what waits and what is done take a row.
 */
const RUN_TASK_GROUPS: readonly RunTaskGroup[] = [
  { title: "RUNNING", row: "card", statuses: [IN_PROGRESS_KEY, IN_REVIEW_KEY] },
  { title: "WAITING", row: "waiting", statuses: ["todo", "unknown"] },
  { title: "DONE", row: "finished", statuses: ["done", "failed", "stopped"] },
]

/** The statuses the progress bar fills, in the order of its runs: only finished work. */
const RUN_TASK_BAR_STATUSES: readonly RunTaskStatus[] = ["done", "failed", "stopped"]

/**
 * The order the tally under the bar lists its statuses in: the bar's own finished ones,
 * then the work under way, then the work still to do. A task in review counts as running,
 * so a run under review is counted once.
 */
const RUN_TASK_TALLY_ORDER: readonly RunTaskStatus[] = [
  ...RUN_TASK_BAR_STATUSES,
  IN_PROGRESS_KEY,
  "todo",
  "unknown",
]

/**
 * The order tasks are listed in, so the work under way leads: the work under way, then
 * what failed or stopped, then the backlog, then what is done.
 */
const RUN_TASK_RANK: Readonly<Record<RunTaskStatus, number>> = {
  [IN_PROGRESS_KEY]: 0,
  [IN_REVIEW_KEY]: 0,
  failed: 1,
  stopped: 1,
  todo: 2,
  unknown: 2,
  done: 3,
}

/** How many tasks hold each status. */
type RunTaskTally = Readonly<Record<RunTaskStatus, number>>

/** The cell a bar's filled run and its empty rest are drawn with. */
const RUN_TASK_BAR_FILLED_CELL = "█"
const RUN_TASK_BAR_EMPTY_CELL = "░"

/** The cell a track's reached stages and its current stage are drawn with. */
const RUN_TASK_TRACK_REACHED_CELL = "━━"
const RUN_TASK_TRACK_PENDING_CELL = "──"

/** The six stages a card's track shows, in order. */
const RUN_TASK_TRACK_STAGES = ["setup", "develop", "gates", "review", "land", "teardown"] as const

/** The track stage of a stage that shares another's cell. */
const RUN_TASK_TRACK_STAGE_OF: Readonly<Record<string, (typeof RUN_TASK_TRACK_STAGES)[number]>> = {
  architect: "develop",
  amend: "develop",
  fix: "develop",
  repair: "develop",
  deliver: "land",
}

/** The spinner's frames; a host's refresh tick advances it one frame per refresh. */
const RUN_TASK_SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const

/** How much of a percentage a whole one is. */
const PERCENT = 100

/** One run of a progress bar: how many cells it spans and the status it fills. */
interface RunTaskBarSegment {
  /** The status the run fills; undefined for the empty rest. */
  readonly status: RunTaskStatus | undefined
  readonly cells: number
}

/** One cell of a card's stage track, and the part of the track it is. */
interface RunTaskTrackCell {
  readonly text: string
  readonly kind: "reached" | "current" | "pending"
}

/** The order tasks are listed in, the work under way first. */
function runTaskRank(status: RunTaskStatus): number {
  return RUN_TASK_RANK[status]
}

/** How many tasks hold each status; the tally counts every task, drawn or not. */
function runTaskTally(statuses: readonly RunTaskStatus[]): RunTaskTally {
  const tally = Object.fromEntries(RUN_TASK_STATUSES.map((status) => [status, 0])) as Record<
    RunTaskStatus,
    number
  >
  for (const status of statuses) {
    tally[status] += 1
  }
  return tally
}

/** How many tasks the tally counts in all. */
function runTaskTallyTotal(tally: RunTaskTally): number {
  return Object.values(tally).reduce((sum, count) => sum + count, 0)
}

/** The count the tally shows for a status; a task in review counts as running. */
function runTaskTallyCount(tally: RunTaskTally, status: RunTaskStatus): number {
  if (status === IN_PROGRESS_KEY) {
    return tally[IN_PROGRESS_KEY] + tally[IN_REVIEW_KEY]
  }
  return tally[status]
}

/**
 * The bar's counter and percentage: done tasks of all, and that share rounded, or a dash with none.
 * Only a run whose every task is done reads 100%.
 */
function runTaskProgressText(tally: RunTaskTally): { counter: string; percent: string } {
  const total = runTaskTallyTotal(tally)
  if (total === 0) {
    return { counter: "0/0", percent: "–" }
  }
  let ceiling = PERCENT
  if (tally.done < total) {
    ceiling -= 1
  }
  return {
    counter: `${tally.done}/${total}`,
    percent: `${Math.min(ceiling, Math.round((tally.done / total) * PERCENT))}%`,
  }
}

/**
 * Cells per filled status by the largest remainder, so they sum to the filled share of `room`. While
 * any of the `total` tasks is unfilled, the last cell stays empty, so only finished work fills the bar.
 * A status with tasks keeps a cell while the cells the bar may fill allow one per present status,
 * taken from an empty cell before the last, else from the status with the most cells; when they do
 * not, the largest remainder decides and a status left without a cell takes only an empty one.
 */
function runTaskFilledCells(counts: readonly number[], total: number, room: number): number[] {
  const exact = counts.map((count) => (count / total) * room)
  const cells = exact.map(Math.floor)
  const filled = counts.reduce((sum, count) => sum + count, 0)
  let cap = room
  if (filled < total) {
    cap -= 1
  }
  const target = Math.min(cap, Math.round((filled / total) * room))
  const order = exact
    .map((value, index) => ({ index, remainder: value - Math.floor(value) }))
    .sort((left, right) => right.remainder - left.remainder)
  let used = cells.reduce((sum, count) => sum + count, 0)
  for (const { index } of order) {
    if (used >= target) {
      break
    }
    cells[index] += 1
    used += 1
  }
  const keepsEveryStatus = counts.filter((count) => count > 0).length <= cap
  counts.forEach((count, index) => {
    if (count === 0 || cells[index] > 0) {
      return
    }
    if (used < cap) {
      cells[index] = 1
      used += 1
    } else if (keepsEveryStatus) {
      cells[cells.indexOf(Math.max(...cells))] -= 1
      cells[index] = 1
    }
  })
  return cells
}

/**
 * The progress bar `width` cells wide (at least one): one run per filled status in the
 * bar's status order, then the empty rest. With no tasks the whole bar is empty.
 */
function runTaskBarSegments(tally: RunTaskTally, width: number): RunTaskBarSegment[] {
  const room = Math.max(1, Math.floor(width))
  const total = runTaskTallyTotal(tally)
  if (total === 0) {
    return [{ status: undefined, cells: room }]
  }
  const cells = runTaskFilledCells(
    RUN_TASK_BAR_STATUSES.map((status) => tally[status]),
    total,
    room,
  )
  const segments: RunTaskBarSegment[] = RUN_TASK_BAR_STATUSES.map((status, index) => ({
    status,
    cells: cells[index] ?? 0,
  })).filter((segment) => segment.cells > 0)
  const rest = room - segments.reduce((sum, segment) => sum + segment.cells, 0)
  if (rest > 0) {
    segments.push({ status: undefined, cells: rest })
  }
  return segments
}

/**
 * The cells of a card's stage track: the ones behind the stage the task is in, that
 * stage's own, and the ones still ahead. A stage the track does not know reaches no
 * cell, so every cell stays pending.
 */
function runTaskTrack(stage: string | undefined): RunTaskTrackCell[] {
  const current =
    stage === undefined
      ? -1
      : RUN_TASK_TRACK_STAGES.findIndex(
          (name) => name === (RUN_TASK_TRACK_STAGE_OF[stage] ?? stage),
        )
  return RUN_TASK_TRACK_STAGES.map((_, index) => {
    if (index < current) {
      return { text: RUN_TASK_TRACK_REACHED_CELL, kind: "reached" as const }
    }
    if (index === current) {
      return { text: RUN_TASK_TRACK_REACHED_CELL, kind: "current" as const }
    }
    return { text: RUN_TASK_TRACK_PENDING_CELL, kind: "pending" as const }
  })
}

/** The spinner frame of one refresh count; any integer, negative included, picks a frame. */
function runTaskSpinnerFrame(frame: number): string {
  const index =
    ((Math.trunc(frame) % RUN_TASK_SPINNER.length) + RUN_TASK_SPINNER.length) %
    RUN_TASK_SPINNER.length
  return RUN_TASK_SPINNER[index]
}

export type {
  RunTaskBarSegment,
  RunTaskGroup,
  RunTaskMark,
  RunTaskRowKind,
  RunTaskStatus,
  RunTaskTally,
  RunTaskTrackCell,
}
export {
  RUN_TASK_BAR_EMPTY_CELL,
  RUN_TASK_BAR_FILLED_CELL,
  RUN_TASK_GROUPS,
  RUN_TASK_MARKS,
  RUN_TASK_SPINNER,
  RUN_TASK_STATUSES,
  RUN_TASK_TALLY_ORDER,
  RUN_TASK_TRACK_PENDING_CELL,
  RUN_TASK_TRACK_REACHED_CELL,
  runTaskBarSegments,
  runTaskFilledCells,
  runTaskProgressText,
  runTaskRank,
  runTaskSpinnerFrame,
  runTaskTally,
  runTaskTallyCount,
  runTaskTallyTotal,
  runTaskTrack,
}
