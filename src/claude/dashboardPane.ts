/**
 * The dashboard pane's model built from the dashboard data (P5-D1): one run row per plan whose run may
 * still be live, the conversation's planning phase and the pending planning branches, one task row per
 * task of each live run with its run-board card (running first), one plan row per plan in the wording
 * the text summary uses, and the engine's recent run events, newest first. The builder is pure over
 * its inputs; the reply loads them and encodes the model. The encoded model always fits one command
 * reply: rows are dropped, least important first, and counted in their section's overflow line until
 * it does.
 */

import { SUMMARY_ARGUMENT_HINT, SUMMARY_COMMAND_NAME } from "../commandText.ts"
import { countOf } from "../countText.ts"
import { checkoutRoot, loadDashboardPlans } from "../dashboard.ts"
import { executionMayBeLive } from "../dashboardRun.ts"
import { type DashboardPlan, RUN_STATE_LABELS } from "../dashboardTypes.ts"
import type { DirectPlanningPhase } from "../planningDirect.ts"
import { MAX_COMMAND_TEXT_CHARS } from "./bridgeProtocol.ts"
import type { CommandContext } from "./commandSupport.ts"
import {
  NO_PLANS_TEXT,
  planParts,
  runParts,
  SUMMARY_SEPARATOR,
  summaryHeader,
} from "./dashboardSummary.ts"
import { boundPlanningPhase } from "./directBinding.ts"
import {
  encodePaneModel,
  MAX_PANE_ROWS,
  MAX_PANE_TASK_ROWS,
  type PaneModel,
  type PaneRunState,
  type PaneTask,
} from "./paneModel.ts"
import {
  finishedTasks,
  liveTasks,
  paneText,
  rankedRows,
  runCardRows,
  tallyOf,
} from "./paneTasks.ts"
import { type RunBoardView, runBoardView } from "./runBoard.ts"
import { recentRunEvents } from "./runEvents.ts"

/** A run's execution label once it was asked to stop. */
const STOPPING_LABEL = RUN_STATE_LABELS.stopping

/**
 * What the pane shows besides the plans: the conversation's planning phase, the recent run events,
 * oldest first, and the run board's cards of the live runs' tasks.
 */
interface PaneExtras {
  readonly planning?: DirectPlanningPhase
  readonly events?: readonly string[]
  readonly board?: RunBoardView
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

/**
 * The line naming where the conversation's own planning stands while it works; a ready phase has
 * none, since its branch is listed while it awaits approval and an approved or removed branch is no
 * longer planning.
 */
function phaseRow(planning: DirectPlanningPhase): string | undefined {
  if (planning.phase === "discovering") {
    return "Planning: discovering how to split the work"
  }
  if (planning.phase === "deciding") {
    return "Planning: waiting for your decisions"
  }
  if (planning.phase === "authoring") {
    return paneText(`Planning: authoring ${countOf(planning.plans, "plan")}`)
  }
  return undefined
}

/** The planning rows: the conversation's phase while it works, then each pending planning branch once. */
function planningRows(plans: readonly DashboardPlan[], planning?: DirectPlanningPhase): string[] {
  const branches = new Set(plans.flatMap((plan) => plan.planningBranch ?? []))
  const rows = [...branches].map((branch) => paneText(`${branch}: awaiting approval`))
  if (planning === undefined) {
    return rows
  }
  return [phaseRow(planning), ...rows].filter((row) => row !== undefined)
}

/** Whether a planning phase is still working toward its branch. */
function planningActive(planning?: DirectPlanningPhase): boolean {
  return planning !== undefined && planning.phase !== "ready"
}

/** The line under the header: a failure at rest says so, where the summary would read idle. */
function headerText(
  plans: readonly DashboardPlan[],
  state: PaneRunState,
  planning: boolean,
  repairing: boolean,
): string {
  if (repairing && !plans.some((plan) => executionMayBeLive(plan.execution))) {
    return `repairing; no run is live; ${countOf(plans.length, "plan")}.`
  }
  if (state !== "error") {
    return summaryHeader(plans, planning)
  }
  const failed = plans.filter(failedAtRest).length
  return `${countOf(failed, "plan")} failed; no run is live; ${countOf(plans.length, "plan")}.`
}

/** Whether a plan with no live run ended failed, or its state cannot be read. */
function failedAtRest(plan: DashboardPlan): boolean {
  return plan.execution === "failed" || plan.checkpointError !== undefined
}

/** The state the header names; planning under way or one run still working outweighs a stop. */
function paneRunState(
  plans: readonly DashboardPlan[],
  live: readonly DashboardPlan[],
  planning?: DirectPlanningPhase,
  repairing = false,
): PaneRunState {
  if (
    repairing ||
    planningActive(planning) ||
    live.some((plan) => plan.execution !== STOPPING_LABEL)
  ) {
    return "running"
  }
  if (live.length > 0) {
    return "stopping"
  }
  if (plans.some(failedAtRest)) {
    return "error"
  }
  return "idle"
}

/** The model of every draft, with the header, state and tally the fitting never changes. */
function assemble(
  fixed: Pick<PaneModel, "header" | "state" | "tally">,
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
  fixed: Pick<PaneModel, "header" | "state" | "tally">,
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
  let tasks = liveTasks(live, extras.board)
  if (live.length === 0) {
    tasks = finishedTasks(plans, extras.board)
  }
  const runCards = runCardRows(plans, extras.board)
  const events = [...(extras.events ?? [])].reverse().map((event) => paneText(event))
  const state = paneRunState(plans, live, extras.planning, runCards.length > 0)
  const fixed = {
    header: paneText(
      headerText(plans, state, planningActive(extras.planning), runCards.length > 0),
    ),
    state,
    tally: tallyOf(tasks),
  }
  // A live run has its own row above, and a checkout with plans is not one with none.
  const atRest = plans.filter((plan) => !executionMayBeLive(plan.execution))
  let noPlans: string | undefined = NO_PLANS_TEXT
  if (plans.length > 0) {
    noPlans = undefined
  }
  return fittedModel(fixed, {
    runs: draft(live.map(runRow), MAX_PANE_ROWS, undefined, summaryOverflow("run")),
    planning: draft(planningRows(plans, extras.planning), MAX_PANE_ROWS, undefined, moreOverflow),
    tasks: draft([...runCards, ...rankedRows(tasks)], MAX_PANE_TASK_ROWS, undefined, moreOverflow),
    plans: draft(atRest.map(planRow), MAX_PANE_ROWS, noPlans, summaryOverflow("plan")),
    events: draft(events, MAX_PANE_ROWS, undefined, moreOverflow),
  })
}

/** The encoded pane model of the context's checkout and conversation, as of now. */
async function dashboardPaneReply(context: CommandContext): Promise<string> {
  const plans = await loadDashboardPlans(await checkoutRoot(context.projectDir))
  const extras = {
    planning: boundPlanningPhase(context.sessionId),
    events: recentRunEvents(),
    board: runBoardView(plans, Date.now()),
  }
  return encodePaneModel(dashboardPaneModel(plans, extras))
}

export type { PaneExtras }
export { dashboardPaneModel, dashboardPaneReply }
