/**
 * The headless /makina summary (D4): the dashboard's plan data as text, for a session with no pane.
 * It reads only the host-neutral dashboard data, so the summary shows the same plans and runs the
 * TUI dashboard shows, one line per plan under a header that says whether a run is live. A summary
 * too long for one command reply is paged in whole plan lines, so no plan is dropped.
 */

import { PRODUCT_NAME, SUMMARY_COMMAND_NAME } from "../commandText.ts"
import { executionMayBeLive, REASON_RUN_STATES, runReason } from "../dashboardRun.ts"
import { type DashboardPlan, RUN_STATE_LABELS } from "../dashboardTypes.ts"
import { truncateReason } from "../dashboardWaveLabels.ts"
import { refusalReason } from "../errorMessage.ts"
import { excerpt, printableExcerpt } from "../excerpt.ts"
import { formatDuration } from "../progress.ts"
import { formatTokenTotal } from "../tokenUsage.ts"
import { MAX_COMMAND_TEXT_CHARS } from "./bridgeProtocol.ts"
import { PANE_TITLE } from "./paneModel.ts"

/** The text of a checkout with no published, staged or legacy plans. */
const NO_PLANS_TEXT = `No ${PANE_TITLE} plans in this checkout yet.`

/** Labels of the run states whose status names a cause, so an ended run is never unexplained. */
const CAUSE_LABELS: ReadonlySet<string> = new Set(
  [...REASON_RUN_STATES].map((state) => RUN_STATE_LABELS[state]),
)

/** Separates the parts of one plan's summary line. */
const SUMMARY_SEPARATOR = "; "

/** Most characters of a plan's title its summary line keeps, so one long heading cannot push other plans out of the reply. */
const MAX_PLAN_TITLE_CHARACTERS = 120

/**
 * Most characters one plan's whole summary line keeps. Far below a page's text bound, so a page always
 * holds at least one line and paging always advances.
 */
const MAX_PLAN_LINE_CHARACTERS = 600

/** Characters a page keeps free for its footer, which names the plans it shows and the next page. */
const PAGE_FOOTER_RESERVE_CHARACTERS = 120

/** A count with its noun, pluralized unless the count is one: "1 plan", "2 plans". */
function countOf(count: number, noun: string): string {
  if (count === 1) {
    return `1 ${noun}`
  }
  return `${count} ${noun}s`
}

/**
 * One plan's summary line: its title, status, run state and progress, then its run time and spend
 * once known, the cause of an ended run, and any unreadable state it carries. Its control characters
 * are made printable, so the line stays one line whatever the title or the run's error text holds.
 */
function planLine(plan: DashboardPlan): string {
  return printableExcerpt(planParts(plan).join(SUMMARY_SEPARATOR), MAX_PLAN_LINE_CHARACTERS)
}

/**
 * A plan's run parts: its run state and progress, then its run time and spend once known. The text
 * summary and the dashboard pane's run row both spell their run labels here, so one rename reaches both.
 */
function runParts(plan: DashboardPlan): string[] {
  const parts = [`run ${plan.execution}`, `progress ${plan.progress}`]
  if (plan.elapsedMs !== undefined) {
    parts.push(`elapsed ${formatDuration(plan.elapsedMs)}`)
  }
  if (plan.tokens !== undefined) {
    parts.push(formatTokenTotal(plan.tokens))
  }
  return parts
}

/** The separated parts of one plan's summary line, before the line is bounded. */
function planParts(plan: DashboardPlan): string[] {
  const parts = [
    `${plan.slug} (${excerpt(plan.title, MAX_PLAN_TITLE_CHARACTERS)}): ${plan.status}`,
    ...runParts(plan),
  ]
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
  return parts
}

/** The first summary line: whether a run is live (or possibly live) and how many plans the checkout has. */
function summaryHeader(plans: readonly DashboardPlan[]): string {
  const live = plans.filter((plan) => executionMayBeLive(plan.execution)).length
  if (live === 0) {
    return `${PRODUCT_NAME}: idle; no run is live; ${countOf(plans.length, "plan")}.`
  }
  return `${PRODUCT_NAME}: ${countOf(live, "run")} live; ${countOf(plans.length, "plan")}.`
}

/** The footer of one page: the plans it shows, and the page that shows the next ones when there is one. */
function pageFooter(
  [first, last]: readonly [number, number],
  total: number,
  page: number,
  pages: number,
): string {
  const shown = `Plans ${first}-${last} of ${total} shown`
  if (page === pages) {
    return `${shown}.`
  }
  return `${shown}; run /${SUMMARY_COMMAND_NAME} ${page + 1} for the next page.`
}

/**
 * The summary pages of a checkout's plans, each within the command reply bound. A checkout that fits
 * one reply is a single page with no footer; otherwise each page holds a header, whole plan lines and a
 * footer, and every plan line appears on exactly one page.
 */
function dashboardSummaryPages(plans: readonly DashboardPlan[]): string[] {
  if (plans.length === 0) {
    return [NO_PLANS_TEXT]
  }
  const header = summaryHeader(plans)
  const lines = plans.map(planLine)
  const whole = [header, ...lines].join("\n")
  if (whole.length <= MAX_COMMAND_TEXT_CHARS) {
    return [whole]
  }
  const pageLimit = MAX_COMMAND_TEXT_CHARS - PAGE_FOOTER_RESERVE_CHARACTERS
  const ranges: Array<readonly [number, number]> = []
  let start = 0
  while (start < lines.length) {
    let end = start + 1
    let length = header.length + 1 + lines[start].length
    while (end < lines.length && length + 1 + lines[end].length <= pageLimit) {
      length += 1 + lines[end].length
      end += 1
    }
    ranges.push([start, end])
    start = end
  }
  return ranges.map(([first, end], index) =>
    [
      header,
      ...lines.slice(first, end),
      pageFooter([first + 1, end], plans.length, index + 1, ranges.length),
    ].join("\n"),
  )
}

export {
  countOf,
  dashboardSummaryPages,
  MAX_PLAN_TITLE_CHARACTERS,
  NO_PLANS_TEXT,
  planParts,
  runParts,
  SUMMARY_SEPARATOR,
  summaryHeader,
}
