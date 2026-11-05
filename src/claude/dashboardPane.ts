/**
 * The dashboard pane's model built from the dashboard data (P5-D1): one run row per plan whose run may
 * still be live, the conversation's planning phase and the pending planning branches, one task row per
 * task of each live run (running first), one plan row per plan in the wording the text summary uses,
 * and the engine's recent run events, newest first. The builder is pure over its inputs; the command
 * loads them and sends the encoded model back. The encoded model always fits one command reply: rows
 * are dropped, least important first, and counted in their section's overflow line until it does.
 */

import { SUMMARY_ARGUMENT_HINT, SUMMARY_COMMAND_NAME } from "../commandText.ts"
import { countOf } from "../countText.ts"
import { executionMayBeLive } from "../dashboardRun.ts"
import type { DashboardPlan, DashboardTask } from "../dashboardTypes.ts"
import { codePointPrefix, printableText } from "../excerpt.ts"
import { IN_PROGRESS_KEY, IN_REVIEW_KEY } from "../externalKeys.ts"
import type { DirectPlanningPhase } from "../planningDirect.ts"
import { formatDuration } from "../progress.ts"
import { formatTokenTotal } from "../tokenUsage.ts"
import { MAX_COMMAND_TEXT_CHARS } from "./bridgeProtocol.ts"
import {
  NO_PLANS_TEXT,
  planParts,
  runParts,
  SUMMARY_SEPARATOR,
  summaryHeader,
} from "./dashboardSummary.ts"
import {
  encodePaneModel,
  MAX_PANE_ROWS,
  MAX_PANE_TASK_ROWS,
  PANE_FIELD_CHARACTERS,
  PANE_TASK_STATUSES,
  PANE_TEXT_CHARACTERS,
  type PaneModel,
  type PaneTally,
  type PaneTask,
  type PaneTaskStatus,
} from "./paneModel.ts"

/**
 * The order tasks are listed in, and so kept when rows are capped: running and in-review work first,
 * then failures, then work still to do, then finished work.
 */
const TASK_RANK: Readonly<Record<PaneTaskStatus, number>> = {
  [IN_PROGRESS_KEY]: 0,
  [IN_REVIEW_KEY]: 0,
  failed: 1,
  todo: 2,
  unknown: 2,
  done: 3,
}

/** What the pane shows besides the plans: the conversation's planning phase and the recent run events, oldest first. */
interface PaneExtras {
  readonly planning?: DirectPlanningPhase
  readonly events?: readonly string[]
}

/** A section before it is fitted: the rows still shown, how many were left out, and its texts. */
interface SectionDraft<Row> {
  readonly rows: Row[]
  hidden: number
  readonly empty?: string
  readonly overflow: (hidden: number) => string
}

/** Every section's draft; the keys are listed in DROP_ORDER, least important first. */
interface PaneDrafts {
  readonly events: SectionDraft<string>
  readonly plans: SectionDraft<string>
  readonly tasks: SectionDraft<PaneTask>
  readonly planning: SectionDraft<string>
  readonly runs: SectionDraft<string>
}

/** The order rows are dropped in when the encoded model is over the reply bound. */
const DROP_ORDER = ["events", "plans", "tasks", "planning", "runs"] as const

/** The line that counts the plan or run rows left out, pointing at the text summary that lists them. */
function summaryOverflow(noun: string): (hidden: number) => string {
  return (hidden) =>
    `${countOf(hidden, noun)} not shown; /${SUMMARY_COMMAND_NAME} ${SUMMARY_ARGUMENT_HINT} lists them as text.`
}

/** The line that counts the task, planning or event rows left out. */
function moreOverflow(hidden: number): string {
  return `+${hidden} more`
}

/** The mark that ends a pane line cut short. */
const CUT_MARK = "…"

/**
 * Pane text is printable, bounded and well formed: a lone surrogate would expand to six characters
 * under JSON. A line over the bound keeps its start and ends in a cut mark, since a pane line is read
 * from its start and a middle cut would hide what it is about.
 */
function paneText(text: string, limit = PANE_TEXT_CHARACTERS): string {
  const printable = printableText(text)
  if (printable.length <= limit) {
    return printable.toWellFormed()
  }
  return `${codePointPrefix(printable, limit - CUT_MARK.length).trimEnd()}${CUT_MARK}`.toWellFormed()
}

/** A draft of at most `cap` rows, the rest counted as hidden. */
function draft<Row>(
  rows: readonly Row[],
  cap: number,
  empty: string | undefined,
  overflow: (hidden: number) => string,
): SectionDraft<Row> {
  const shown = rows.slice(0, cap)
  return { rows: shown, hidden: rows.length - shown.length, empty, overflow }
}

/** The finished section of a draft: its rows, its empty text (the plan section's) when it never had any, and its overflow line. */
function section<Row>(drafted: SectionDraft<Row>): {
  rows: Row[]
  empty?: string
  overflow?: string
} {
  const built: { rows: Row[]; empty?: string; overflow?: string } = { rows: drafted.rows }
  if (drafted.rows.length + drafted.hidden === 0 && drafted.empty !== undefined) {
    built.empty = drafted.empty
  }
  if (drafted.hidden > 0) {
    built.overflow = drafted.overflow(drafted.hidden)
  }
  return built
}

/** A plan's row: the summary's own plan line parts, bounded to one pane line. */
function planRow(plan: DashboardPlan): string {
  return paneText(planParts(plan).join(SUMMARY_SEPARATOR))
}

/** A live run's row: its slug, then the run parts the text summary shows for the same run. */
function runRow(plan: DashboardPlan): string {
  return paneText([plan.slug, ...runParts(plan)].join(SUMMARY_SEPARATOR))
}

/** One task's row: its status, id and title, then its stage, run time and spend once known. */
function taskRow(task: DashboardTask): PaneTask {
  const row: { -readonly [Key in keyof PaneTask]: PaneTask[Key] } = {
    status: task.status,
    id: paneText(task.id, PANE_FIELD_CHARACTERS),
    title: paneText(task.title),
  }
  if (task.stage !== undefined && task.stage.trim() !== "") {
    row.stage = paneText(task.stage, PANE_FIELD_CHARACTERS)
  }
  if (task.elapsedMs !== undefined) {
    row.elapsed = paneText(formatDuration(task.elapsedMs), PANE_FIELD_CHARACTERS)
  }
  if (task.tokens !== undefined) {
    row.tokens = paneText(formatTokenTotal(task.tokens), PANE_FIELD_CHARACTERS)
  }
  return row
}

/** The tasks of the live runs that run: a legacy gated packet is never run or counted. */
function liveTasks(live: readonly DashboardPlan[]): DashboardTask[] {
  return live.flatMap((plan) => plan.tasks.filter((task) => task.gated !== true))
}

/** How many of `tasks` hold each status. */
function tallyOf(tasks: readonly DashboardTask[]): PaneTally {
  const tally = Object.fromEntries(PANE_TASK_STATUSES.map((status) => [status, 0])) as Record<
    PaneTaskStatus,
    number
  >
  for (const task of tasks) {
    tally[task.status] += 1
  }
  return tally
}

/** The line naming where the conversation's own planning stands. */
function phaseRow(planning: DirectPlanningPhase): string {
  if (planning.phase === "discovering") {
    return "Planning: discovering how to split the work"
  }
  if (planning.phase === "deciding") {
    return "Planning: waiting for your decisions"
  }
  if (planning.phase === "authoring") {
    return paneText(`Planning: authoring ${countOf(planning.plans, "plan")}`)
  }
  return paneText(`Planning: ready on ${planning.branch}`)
}

/**
 * The planning rows: the conversation's phase first, then each pending planning branch once. A ready
 * phase whose branch is already listed as pending adds no row of its own.
 */
function planningRows(plans: readonly DashboardPlan[], planning?: DirectPlanningPhase): string[] {
  const branches = new Set(plans.flatMap((plan) => plan.planningBranch ?? []))
  const rows = [...branches].map((branch) => paneText(`${branch}: awaiting approval`))
  if (planning === undefined || (planning.phase === "ready" && branches.has(planning.branch))) {
    return rows
  }
  return [phaseRow(planning), ...rows]
}

/** Whether a planning phase is still working toward its branch. */
function planningActive(planning?: DirectPlanningPhase): boolean {
  return planning !== undefined && planning.phase !== "ready"
}

/** The model of every draft, with the header, activity and tally the fitting never changes. */
function assemble(
  fixed: Pick<PaneModel, "header" | "active" | "tally">,
  drafts: PaneDrafts,
): PaneModel {
  return {
    ...fixed,
    runs: section(drafts.runs),
    planning: section(drafts.planning),
    tasks: section(drafts.tasks),
    plans: section(drafts.plans),
    events: section(drafts.events),
  }
}

/**
 * The model, its rows dropped from the end of the least important section first until its encoding
 * fits one command reply. With every row dropped the rest is a bounded handful of lines far under
 * the bound, so the loop always ends fitting.
 */
function fittedModel(
  fixed: Pick<PaneModel, "header" | "active" | "tally">,
  drafts: PaneDrafts,
): PaneModel {
  let model = assemble(fixed, drafts)
  let key = DROP_ORDER.find((name) => drafts[name].rows.length > 0)
  while (key !== undefined && encodePaneModel(model).length > MAX_COMMAND_TEXT_CHARS) {
    const drafted: SectionDraft<unknown> = drafts[key]
    drafted.rows.pop()
    drafted.hidden += 1
    model = assemble(fixed, drafts)
    key = DROP_ORDER.find((name) => drafts[name].rows.length > 0)
  }
  return model
}

/** The pane model of a checkout's loaded plans and the conversation's planning and run events. */
function dashboardPaneModel(plans: readonly DashboardPlan[], extras: PaneExtras = {}): PaneModel {
  const live = plans.filter((plan) => executionMayBeLive(plan.execution))
  const tasks = liveTasks(live)
  const ranked = [...tasks].sort((left, right) => TASK_RANK[left.status] - TASK_RANK[right.status])
  const events = [...(extras.events ?? [])].reverse().map((event) => paneText(event))
  const fixed = {
    header: paneText(summaryHeader(plans, planningActive(extras.planning))),
    active: live.length > 0 || planningActive(extras.planning),
    tally: tallyOf(tasks),
  }
  return fittedModel(fixed, {
    runs: draft(live.map(runRow), MAX_PANE_ROWS, undefined, summaryOverflow("run")),
    planning: draft(planningRows(plans, extras.planning), MAX_PANE_ROWS, undefined, moreOverflow),
    tasks: draft(ranked.map(taskRow), MAX_PANE_TASK_ROWS, undefined, moreOverflow),
    plans: draft(plans.map(planRow), MAX_PANE_ROWS, NO_PLANS_TEXT, summaryOverflow("plan")),
    events: draft(events, MAX_PANE_ROWS, undefined, moreOverflow),
  })
}

export type { PaneExtras }
export { dashboardPaneModel }
