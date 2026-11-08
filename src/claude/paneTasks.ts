/**
 * The dashboard pane's task rows: the tasks of the live runs merged with their run-board cards, in
 * the order the pane keeps them, the tally of their statuses, and the bound every pane line is cut to.
 * A card overrides a task's status, since the packet and checkpoint show a task in setup as to do and
 * one in teardown as done.
 */

import type { DashboardPlan, DashboardTask } from "../dashboardTypes.ts"
import { printableStart } from "../excerpt.ts"
import { IN_PROGRESS_KEY, IN_REVIEW_KEY } from "../externalKeys.ts"
import { formatDuration } from "../progress.ts"
import { RUN_CARD_IDS } from "../taskStages.ts"
import { formatTokenTotal } from "../tokenUsage.ts"
import { PANE_FIELD_CHARACTERS, PANE_TEXT_CHARACTERS } from "./paneFields.ts"
import {
  PANE_TASK_STATUSES,
  type PaneTally,
  type PaneTask,
  type PaneTaskStatus,
  RUN_SCOPE,
} from "./paneModel.ts"
import { boardKey, type RunBoardView, type TaskCard } from "./runBoard.ts"

/**
 * The order tasks are listed in, and so kept when rows are capped: running and in-review work first,
 * then failures and stops, then work still to do, then finished work.
 */
const TASK_RANK: Readonly<Record<PaneTaskStatus, number>> = {
  [IN_PROGRESS_KEY]: 0,
  [IN_REVIEW_KEY]: 0,
  failed: 1,
  stopped: 1,
  todo: 2,
  unknown: 2,
  done: 3,
}

/** The vendor prefix a card leaves off a model id, as a card has little room. */
const MODEL_VENDOR_PREFIX = /^claude-/u

/** One task of a live run with its plan's slug and its card, once the board can say anything about it. */
interface LiveTask {
  readonly task: DashboardTask
  readonly plan: string
  readonly card?: TaskCard
}

/**
 * Pane text is printable, bounded and well formed: a lone surrogate would expand to six characters
 * under JSON. A line over the bound keeps its start and ends in a cut mark, since a pane line is read
 * from its start and a middle cut would hide what it is about.
 */
function paneText(text: string, limit = PANE_TEXT_CHARACTERS): string {
  return printableStart(text, limit).toWellFormed()
}

/** A task's status: its card's, which knows a setup or teardown the packet does not show, else its own. */
function statusOf({ task, card }: LiveTask): PaneTaskStatus {
  return card?.status ?? task.status
}

/** A card's fields on a task row: its stage clock, why the stage runs, and the role's model. */
function cardFields(card: TaskCard): Partial<PaneTask> {
  return {
    stageElapsed: paneText(formatDuration(card.stageElapsedMs), PANE_FIELD_CHARACTERS),
    ...(card.agentId !== undefined && { agentId: card.agentId }),
    ...(card.note !== undefined && { note: paneText(card.note) }),
    ...(card.model !== undefined && {
      model: paneText(card.model.replace(MODEL_VENDOR_PREFIX, ""), PANE_FIELD_CHARACTERS),
    }),
  }
}

/**
 * One task's row: its status, id and title, then its stage, clocks, spend and card fields once known.
 * A failed task names its plan for a retry when neither its id nor its plan's slug was cut.
 */
function taskRow(entry: LiveTask): PaneTask {
  const { task, plan, card } = entry
  const row: { -readonly [Key in keyof PaneTask]: PaneTask[Key] } = {
    status: statusOf(entry),
    id: paneText(task.id, PANE_FIELD_CHARACTERS),
    title: paneText(task.title),
  }
  if (row.status === "failed" && row.id === task.id && paneText(plan) === plan) {
    row.retryPlan = plan
  }
  const stage = card?.stage ?? task.stage
  if (stage !== undefined && stage.trim() !== "") {
    row.stage = paneText(stage, PANE_FIELD_CHARACTERS)
  }
  if (task.elapsedMs !== undefined) {
    row.elapsed = paneText(formatDuration(task.elapsedMs), PANE_FIELD_CHARACTERS)
  }
  if (task.tokens !== undefined) {
    row.tokens = paneText(formatTokenTotal(task.tokens), PANE_FIELD_CHARACTERS)
  }
  if (card === undefined) {
    return row
  }
  return { ...row, ...cardFields(card) }
}

/** The tasks of the live runs that run, with their cards: a legacy gated packet is never run or counted. */
function liveTasks(live: readonly DashboardPlan[], board?: RunBoardView): LiveTask[] {
  return live.flatMap((plan) =>
    plan.tasks
      .filter((task) => task.gated !== true)
      .map((task) => ({ task, plan: plan.slug, card: board?.get(boardKey(plan.slug, task.id)) })),
  )
}

/**
 * The tasks a person keeps seeing once nothing is live: the ones the last run finished, until the
 * next run starts.
 */
function finishedTasks(plans: readonly DashboardPlan[], board?: RunBoardView): LiveTask[] {
  return liveTasks(plans, board).filter((entry) => entry.card !== undefined)
}

/** The cards of the run itself: each plan's integration or repair at work, before its tasks. */
function runCardRows(plans: readonly DashboardPlan[], board?: RunBoardView): PaneTask[] {
  return plans.flatMap((plan) =>
    RUN_CARD_IDS.flatMap((id) => {
      const card = board?.get(boardKey(plan.slug, id))
      if (card === undefined) {
        return []
      }
      const row: PaneTask = {
        status: card.status,
        id,
        title: paneText(plan.slug),
        stage: paneText(card.stage, PANE_FIELD_CHARACTERS),
        scope: RUN_SCOPE,
      }
      return [{ ...row, ...cardFields(card) }]
    }),
  )
}

/** The rows of `tasks` in the pane's order; tasks of one rank keep theirs. */
function rankedRows(tasks: readonly LiveTask[]): PaneTask[] {
  return tasks.map(taskRow).sort((left, right) => TASK_RANK[left.status] - TASK_RANK[right.status])
}

/** How many of `tasks` hold each status. */
function tallyOf(tasks: readonly LiveTask[]): PaneTally {
  const tally = Object.fromEntries(PANE_TASK_STATUSES.map((status) => [status, 0])) as Record<
    PaneTaskStatus,
    number
  >
  for (const task of tasks) {
    tally[statusOf(task)] += 1
  }
  return tally
}

export { finishedTasks, liveTasks, paneText, rankedRows, runCardRows, tallyOf }
