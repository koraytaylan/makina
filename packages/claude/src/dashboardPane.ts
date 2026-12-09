/**
 * The dashboard pane's model built from the dashboard data (P5-D1): the conversation's planning phase
 * and the pending planning branches, one task row per task of each live run with its run-board card
 * (running first), the engine's recent run events, newest first, and one row per plan in the order
 * the dashboard loads them (panePlans.ts). The builder is pure over its inputs; the reply loads them,
 * keeps the plan rows for the mod's page requests and encodes the rest. That encoding always fits one
 * command reply: rows are dropped, least important first, and counted in their section's overflow
 * line until it does.
 */

import { countOf } from "@makina/core/countText.ts"
import { checkoutRoot, loadDashboardPlans } from "@makina/core/dashboard.ts"
import { executionMayBeLive } from "@makina/core/dashboardRun.ts"
import { type DashboardPlan, RUN_STATE_LABELS } from "@makina/core/dashboardTypes.ts"
import { type DashboardWork, loadDashboardWork } from "@makina/core/dashboardWork.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"
import type { DirectPlanningPhase } from "@makina/core/planningDirect.ts"
import { readFactoryActivity } from "@makina/core/progress.ts"
import { type RunPhase, runPhase } from "@makina/core/runPhase.ts"
import { MAX_COMMAND_TEXT_CHARS } from "./bridgeProtocol.ts"
import type { CommandContext } from "./commandSupport.ts"
import { NO_PLANS_TEXT, summaryHeader } from "./dashboardSummary.ts"
import { boundPlanningPhase } from "./directBinding.ts"
import {
  encodePaneModel,
  MAX_PANE_ROWS,
  MAX_PANE_TASK_ROWS,
  type PaneModel,
  type PaneRunState,
  type PaneTask,
} from "./paneModel.ts"
import { panePlanDigest, planRows, rememberPanePlans } from "./panePlans.ts"
import {
  finishedTasks,
  liveTasks,
  paneText,
  rankedRows,
  runCardRows,
  tallyOf,
} from "./paneTasks.ts"
import { workHeading, workRows } from "./paneWork.ts"
import { MAX_PANE_WORK_ROWS } from "./paneWorkModel.ts"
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
  /** Each live run's host phase, for the run it works no task in. */
  readonly phases?: readonly RunPhase[]
  /** The work the settings' tracker lists, none when the plans are the source. */
  readonly work?: DashboardWork
}

/** A section before it is fitted: the rows still shown and how many were left out. */
interface SectionDraft<Row> {
  readonly rows: Row[]
  hidden: number
}

/** Every section's draft; the keys are listed in DROP_ORDER, least important first. */
interface PaneDrafts {
  readonly events: SectionDraft<string>
  readonly tasks: SectionDraft<PaneTask>
  readonly planning: SectionDraft<string>
  readonly phases: SectionDraft<string>
  readonly work: SectionDraft<string>
}

/** What the fitting never changes; the plan index stands for its rows, which travel in pages. */
type FixedFields = Pick<PaneModel, "header" | "state" | "tally" | "plans"> & {
  readonly workHeading: string
}

/** The order rows are dropped in when the encoded model is over the reply bound. */
const DROP_ORDER = ["events", "work", "tasks", "planning", "phases"] as const

/** One line per host phase: its headline, its plan, and what it is on and for how long. */
function phaseRows(phases: readonly RunPhase[]): string[] {
  return phases.map((phase) =>
    paneText(`${phase.headline} · ${phase.plan}: ${phase.detail.join(" · ")}`),
  )
}

/**
 * The host phases of the checkout's live runs; a live run with no phase has none to show, and a run
 * whose activity snapshot cannot be read has a row that says so with the cause, leaving the others.
 */
async function livePhases(
  projectDir: string,
  plans: readonly DashboardPlan[],
): Promise<RunPhase[]> {
  const root = await checkoutRoot(projectDir)
  const at = Date.now()
  const live = plans.filter((plan) => executionMayBeLive(plan.execution))
  const phases = await Promise.all(
    live.map(async (plan): Promise<RunPhase | undefined> => {
      try {
        return runPhase(plan, await readFactoryActivity(root, plan.slug), at)
      } catch (error) {
        return {
          plan: plan.slug,
          tone: "failed",
          headline: "Activity snapshot unreadable",
          detail: [errorMessage(error)],
        }
      }
    }),
  )
  return phases.flatMap((phase) => phase ?? [])
}

/** A draft of at most `cap` rows, the rest counted as hidden. */
function draft<Row>(rows: readonly Row[], cap: number): SectionDraft<Row> {
  const shown = rows.slice(0, cap)
  return { rows: shown, hidden: rows.length - shown.length }
}

/** The finished section of a draft: its rows and the line that counts the rows left out. */
function section<Row>(drafted: SectionDraft<Row>): { rows: Row[]; overflow?: string } {
  const built: { rows: Row[]; overflow?: string } = { rows: drafted.rows }
  if (drafted.hidden > 0) {
    built.overflow = `+${drafted.hidden} more`
  }
  return built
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

/** A planning batch's row wording: one still authoring has no reviewed head to approve yet. */
function batchWording(plan: DashboardPlan): string {
  if (plan.planningAuthoring) {
    return "unreviewed"
  }
  return "awaiting approval"
}

/** The planning rows: the conversation's phase while it works, then each pending planning branch once. */
function planningRows(plans: readonly DashboardPlan[], planning?: DirectPlanningPhase): string[] {
  const branches = new Map<string, string>()
  for (const plan of plans) {
    if (plan.planningBranch) {
      branches.set(plan.planningBranch, batchWording(plan))
    }
  }
  const rows = [...branches].map(([branch, state]) => paneText(`${branch}: ${state}`))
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

/** The model of every draft, with the fields the fitting never changes. */
function assemble(fixed: FixedFields, drafts: PaneDrafts): PaneModel {
  const { workHeading: title, ...rest } = fixed
  return {
    ...rest,
    work: { title, ...section(drafts.work) },
    planning: section(drafts.planning),
    phases: section(drafts.phases),
    tasks: section(drafts.tasks),
    events: section(drafts.events),
  }
}

/**
 * The model, its rows dropped from the end of the least important section first until its encoding
 * fits one command reply. With every row dropped the rest is a bounded handful of lines far under
 * the bound, so the loop always ends fitting.
 */
function fittedModel(fixed: FixedFields, drafts: PaneDrafts): PaneModel {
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

/**
 * The pane model of a checkout's loaded plans and the conversation's planning and run events, with
 * every plan's row in the order the plans came, which is the dashboard's, newest first. The fitting
 * judges the encoded model, which leaves the plan rows out.
 */
function dashboardPaneModel(plans: readonly DashboardPlan[], extras: PaneExtras = {}): PaneModel {
  const live = plans.filter((plan) => executionMayBeLive(plan.execution))
  let tasks = liveTasks(live, extras.board)
  if (live.length === 0) {
    tasks = finishedTasks(plans, extras.board)
  }
  const runCards = runCardRows(plans, extras.board)
  const events = [...(extras.events ?? [])].reverse().map((event) => paneText(event))
  const state = paneRunState(plans, live, extras.planning, runCards.length > 0)
  const rows = planRows(plans)
  const fixed = {
    header: paneText(
      headerText(plans, state, planningActive(extras.planning), runCards.length > 0),
    ),
    state,
    tally: tallyOf(tasks),
    workHeading: workHeading(extras.work),
    plans: {
      total: rows.length,
      digest: panePlanDigest(rows),
      rows,
      ...(rows.length === 0 && { empty: NO_PLANS_TEXT }),
    },
  }
  return fittedModel(fixed, {
    planning: draft(planningRows(plans, extras.planning), MAX_PANE_ROWS),
    phases: draft(phaseRows(extras.phases ?? []), MAX_PANE_ROWS),
    work: draft(workRows(extras.work), MAX_PANE_WORK_ROWS),
    tasks: draft([...runCards, ...rankedRows(tasks)], MAX_PANE_TASK_ROWS),
    events: draft(events, MAX_PANE_ROWS),
  })
}

/**
 * The encoded pane model of the context's checkout and conversation, as of now. Its plan rows stay
 * here as the latest snapshot, for the page requests the reply's digest names.
 */
async function dashboardPaneReply(context: CommandContext): Promise<string> {
  const root = await checkoutRoot(context.projectDir)
  const [plans, work] = await Promise.all([loadDashboardPlans(root), loadDashboardWork(root)])
  const extras = {
    work,
    planning: boundPlanningPhase(context.sessionId),
    events: recentRunEvents(),
    board: runBoardView(plans, Date.now()),
    phases: await livePhases(context.projectDir, plans),
  }
  const model = dashboardPaneModel(plans, extras)
  rememberPanePlans(model.plans)
  return encodePaneModel(model)
}

export type { PaneExtras }
export { dashboardPaneModel, dashboardPaneReply }
