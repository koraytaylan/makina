/**
 * The headless /makina summary (D4): the dashboard's plan data as text, for a session with no pane.
 * It reads only the host-neutral dashboard data, so the summary shows the same plans and runs the
 * TUI dashboard shows, one line per plan under a header that says whether a run is live. A summary
 * too long for one command reply is paged in whole plan lines, so no plan is dropped.
 */

import { SUMMARY_COMMAND_NAME } from "@makina/core/commandText.ts"
import { countOf } from "@makina/core/countText.ts"
import { executionMayBeLive, REASON_RUN_STATES, runReason } from "@makina/core/dashboardRun.ts"
import { type DashboardPlan, RUN_STATE_LABELS } from "@makina/core/dashboardTypes.ts"
import { truncateReason } from "@makina/core/dashboardWaveLabels.ts"
import { refusalReason } from "@makina/core/errorMessage.ts"
import { excerpt, printableExcerpt } from "@makina/core/excerpt.ts"
import { formatDuration } from "@makina/core/progress.ts"
import { formatTokenTotal } from "@makina/core/tokenUsage.ts"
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

/**
 * One plan's summary line: its title, status, run state and progress, then its run time and spend
 * once known, the cause of an ended run, and any unreadable state it carries. Its control characters
 * are made printable, so the line stays one line whatever the title or the run's error text holds.
 */
function planLine(plan: DashboardPlan): string {
  return printableExcerpt(planParts(plan).join(SUMMARY_SEPARATOR), MAX_PLAN_LINE_CHARACTERS)
}

/** A plan's run parts: its run state and progress, then its run time and spend once known. */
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

/**
 * A plan's name, its title when that says more than the slug, and its status, which a live run's
 * parts state better than a packet that still reads to do.
 */
function planHead(plan: DashboardPlan): string {
  let name = plan.slug
  if (plan.title !== plan.slug) {
    name = `${plan.slug} (${excerpt(plan.title, MAX_PLAN_TITLE_CHARACTERS)})`
  }
  if (executionMayBeLive(plan.execution)) {
    return name
  }
  return `${name}: ${plan.status}`
}

/**
 * What a plan's summary line and its pane note both name: the cause of an ended run and any
 * unreadable state the plan carries.
 */
function planCauses(plan: DashboardPlan): string[] {
  const causes: string[] = []
  const cause = runReason(plan.lockError, plan.checkpoint)
  if (cause !== undefined && CAUSE_LABELS.has(plan.execution)) {
    causes.push(truncateReason(cause))
  }
  if (plan.checkpointError !== undefined) {
    causes.push(`unreadable state: ${truncateReason(refusalReason(plan.checkpointError))}`)
  }
  if (plan.readError !== undefined) {
    causes.push(`unreadable: ${truncateReason(plan.readError)}`)
  }
  return causes
}

/** The separated parts of one plan's summary line, before the line is bounded. */
function planParts(plan: DashboardPlan): string[] {
  return [planHead(plan), ...runParts(plan), ...planCauses(plan)]
}

/**
 * The first summary line: whether a run is live (or possibly live) and how many plans the checkout
 * has. With no run live it says idle, or planning while the conversation's planning is at work.
 */
function summaryHeader(plans: readonly DashboardPlan[], planning = false): string {
  const live = plans.filter((plan) => executionMayBeLive(plan.execution)).length
  if (live === 0) {
    let state = "idle"
    if (planning) {
      state = "planning"
    }
    return `${state}; no run is live; ${countOf(plans.length, "plan")}.`
  }
  return `${countOf(live, "run")} live; ${countOf(plans.length, "plan")}.`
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
  dashboardSummaryPages,
  MAX_PLAN_TITLE_CHARACTERS,
  NO_PLANS_TEXT,
  planCauses,
  SUMMARY_SEPARATOR,
  summaryHeader,
}
