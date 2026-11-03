/**
 * The headless /makina summary (D4): the dashboard's plan data as text, for a session with no pane.
 * It reads only the host-neutral dashboard data, so the summary shows the same plans and runs the
 * TUI dashboard shows, one line per plan under a header that says whether a run is live.
 */

import {
  type DashboardPlan,
  executionMayBeLive,
  REASON_RUN_STATES,
  RUN_STATE_LABELS,
  runReason,
} from "../dashboard.ts"
import { truncateReason } from "../dashboardWaves.ts"
import { refusalReason } from "../errorMessage.ts"
import { excerpt } from "../excerpt.ts"
import { formatDuration } from "../progress.ts"
import { formatTokenTotal } from "../tokenUsage.ts"

/** The text of a checkout with no published, staged or legacy plans. */
const NO_PLANS_TEXT = "No Makina plans in this checkout yet."

/** Labels of the run states whose status names a cause, so an ended run is never unexplained. */
const CAUSE_LABELS: ReadonlySet<string> = new Set(
  [...REASON_RUN_STATES].map((state) => RUN_STATE_LABELS[state]),
)

/** Separates the parts of one plan's summary line. */
const SUMMARY_SEPARATOR = "; "

/** Most characters of a plan's title its summary line keeps, so one long heading cannot push other plans out of the reply. */
const MAX_PLAN_TITLE_CHARACTERS = 120

/** A count with its noun, pluralized unless the count is one: "1 plan", "2 plans". */
function countOf(count: number, noun: string): string {
  if (count === 1) {
    return `1 ${noun}`
  }
  return `${count} ${noun}s`
}

/**
 * One plan's summary line: its title, status, run state and progress, then its run time and spend
 * once known, the cause of an ended run, and any unreadable state it carries.
 */
function planLine(plan: DashboardPlan): string {
  const parts = [
    `${plan.slug} (${excerpt(plan.title, MAX_PLAN_TITLE_CHARACTERS)}): ${plan.status}`,
    `run ${plan.execution}`,
    `progress ${plan.progress}`,
  ]
  if (plan.elapsedMs !== undefined) {
    parts.push(`elapsed ${formatDuration(plan.elapsedMs)}`)
  }
  if (plan.tokens !== undefined) {
    parts.push(formatTokenTotal(plan.tokens))
  }
  const cause = runReason(plan.lockError, plan.checkpoint)
  if (cause !== undefined && CAUSE_LABELS.has(plan.execution)) {
    parts.push(truncateReason(cause))
  }
  if (plan.checkpointError !== undefined) {
    parts.push(`unreadable state: ${truncateReason(refusalReason(plan.checkpointError))}`)
  }
  if (plan.readError !== undefined) {
    parts.push(`unreadable: ${truncateReason(plan.readError)}`)
  }
  return parts.join(SUMMARY_SEPARATOR)
}

/** The first summary line: whether a run is live (or possibly live) and how many plans the checkout has. */
function summaryHeader(plans: readonly DashboardPlan[]): string {
  const live = plans.filter((plan) => executionMayBeLive(plan.execution)).length
  if (live === 0) {
    return `Makina: idle; no run is live; ${countOf(plans.length, "plan")}.`
  }
  return `Makina: ${countOf(live, "run")} live; ${countOf(plans.length, "plan")}.`
}

/** The summary text of a checkout's plans: a header line, then one line per plan. */
function dashboardSummaryText(plans: readonly DashboardPlan[]): string {
  if (plans.length === 0) {
    return NO_PLANS_TEXT
  }
  return [summaryHeader(plans), ...plans.map(planLine)].join("\n")
}

export { dashboardSummaryText, MAX_PLAN_TITLE_CHARACTERS }
