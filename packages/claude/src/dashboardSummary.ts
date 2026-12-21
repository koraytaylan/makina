/**
 * The headless /makina summary (D4): the dashboard's plan data as text, for a session with no pane.
 * It reads only the host-neutral dashboard data, so the summary shows the same plans and runs the
 * TUI dashboard shows. It opens with the Now view's state word and the plan count, then one line per
 * block of work under way (its subject, its step and its sentence), then one line per plan. A long summary
 * is paged in whole plan lines, so no plan is dropped. When the
 * settings name a tracker, its work follows the plans, one line per item.
 */

import { SUMMARY_COMMAND_NAME } from "@makina/core/commandText.ts"
import { countOf } from "@makina/core/countText.ts"
import {
  dependencyViews,
  needsText,
  type PlanDependencyView,
  unblocksText,
} from "@makina/core/dashboardDependencies.ts"
import { executionMayBeLive, REASON_RUN_STATES, runReason } from "@makina/core/dashboardRun.ts"
import { type DashboardPlan, RUN_STATE_LABELS } from "@makina/core/dashboardTypes.ts"
import { truncateReason } from "@makina/core/dashboardWaveLabels.ts"
import type { DashboardWork } from "@makina/core/dashboardWork.ts"
import { refusalReason } from "@makina/core/errorMessage.ts"
import { excerpt, printableExcerpt, printableStart } from "@makina/core/excerpt.ts"
import { emptyNowView } from "@makina/core/nowViewEmpty.ts"
import type { NowBlock, NowView } from "@makina/core/nowViewTypes.ts"
import { formatDuration } from "@makina/core/progress.ts"
import { formatTokenTotal } from "@makina/core/tokenUsage.ts"
import { MAX_COMMAND_TEXT_CHARS } from "./bridgeProtocol.ts"
import { PANE_TITLE } from "./paneModel.ts"
import { blockCommandLines, quietCommandLines, summaryBudget } from "./summaryActions.ts"
import { workHeading, workRows } from "./summaryWork.ts"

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
function planLine(plan: DashboardPlan, view?: PlanDependencyView): string {
  return printableExcerpt(planParts(plan, view).join(SUMMARY_SEPARATOR), MAX_PLAN_LINE_CHARACTERS)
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

/** What a plan needs and what still waits on it, as the parts of its summary line. */
function dependencyParts(view?: PlanDependencyView): string[] {
  if (view === undefined) {
    return []
  }
  const parts: string[] = []
  if (view.needs.length > 0) {
    parts.push(`needs ${needsText(view.needs)}`)
  }
  if (view.unblocks.length > 0) {
    parts.push(`unblocks ${unblocksText(view.unblocks)}`)
  }
  return parts
}

/** The separated parts of one plan's summary line, before the line is bounded. */
function planParts(plan: DashboardPlan, view?: PlanDependencyView): string[] {
  return [planHead(plan), ...runParts(plan), ...dependencyParts(view), ...planCauses(plan)]
}

/** Most characters one block's summary line keeps, so the header of a page stays far under the reply bound. */
const MAX_BLOCK_LINE_CHARACTERS = 200
/** Reserve the same space even when idle so a changing header cannot move page boundaries. */
const HEADER_RESERVE = 2200
/** Keep all eight blocks and six failures beside ten action and quiet lines and the watch. */
const COMPACT_LINE_CHARACTERS = 60

/** One block of work under way as a line: its subject, its current step and its sentence. */
function blockLine(block: NowBlock, limit: number): string {
  const { label, title } = block.subject
  const subject = [label, title].filter((part) => part !== undefined).join(" ")
  const step = block.rail.steps[block.rail.current] ?? ""
  return printableStart(
    [subject, step, block.sentence].filter((part) => part !== "").join(" · "),
    limit,
  )
}

/**
 * The summary's opening lines: the view's state word and how many plans the checkout has, then one
 * line for each block of work under way, each followed by the commands it offers, or what the view says
 * when nothing is; the quiet rows that offer a command close them.
 */
function summaryHeader(
  plans: readonly DashboardPlan[],
  view: NowView,
  limit = MAX_BLOCK_LINE_CHARACTERS,
): string {
  const lines = [`${view.state}; ${countOf(plans.length, "plan")}.`]
  if (view.idle !== undefined) {
    const { headline, lines: more } = view.idle
    lines.push(
      ...[headline, ...more].map((line) => printableExcerpt(line, MAX_BLOCK_LINE_CHARACTERS)),
    )
  }
  for (const failure of view.failures) {
    lines.push(printableStart(failure, limit))
  }
  const budget = summaryBudget()
  for (const block of view.blocks) {
    lines.push(blockLine(block, limit), ...blockCommandLines(block, budget))
  }
  if (view.moreBlocks > 0) {
    lines.push(`+${view.moreBlocks} more under way`)
  }
  if (view.idle === undefined && view.watch.kind !== "off") {
    lines.push(printableExcerpt(view.watch.text, MAX_BLOCK_LINE_CHARACTERS))
  }
  lines.push(...quietCommandLines(view, budget))
  const header = lines.join("\n")
  if (header.length > HEADER_RESERVE && limit > COMPACT_LINE_CHARACTERS) {
    return summaryHeader(plans, view, COMPACT_LINE_CHARACTERS)
  }
  return header
}

/** The footer of one page: the lines of `noun` it shows, and the page that shows the next ones when there is one. */
function pageFooter(
  noun: string,
  range: readonly [number, number],
  count: { total: number; page: number; pages: number },
): string {
  const [first, last] = range
  const { total, page, pages } = count
  const shown = `${noun} ${first}-${last} of ${total} shown`
  if (page === pages) {
    return `${shown}.`
  }
  return `${shown}; run /${SUMMARY_COMMAND_NAME} ${page + 1} for the next page.`
}

/**
 * The ranges of `lines`, as start (inclusive) and end (exclusive) indexes, that each fit a page under
 * the reserved header and optional section heading. Every range holds at least one line, so paging always advances.
 */
function pageRanges(lines: readonly string[], heading = ""): Array<readonly [number, number]> {
  const pageLimit = MAX_COMMAND_TEXT_CHARS - PAGE_FOOTER_RESERVE_CHARACTERS
  const ranges: Array<readonly [number, number]> = []
  let start = 0
  while (start < lines.length) {
    let end = start + 1
    let length = HEADER_RESERVE + heading.length + 1 + lines[start].length
    while (end < lines.length && length + 1 + lines[end].length <= pageLimit) {
      length += 1 + lines[end].length
      end += 1
    }
    ranges.push([start, end])
    start = end
  }
  return ranges
}

/** The heading over the tracker's work lines, naming the tracker and what its settings select. */
function workHeader(work: DashboardWork): string {
  return `Work from ${workHeading(work)}`
}

/**
 * The summary pages of a checkout's plans under the Now view's opening lines, and of the tracker's
 * work when the settings name one, within the command reply bound. A single page has no footer. Each numbered
 * page holds a header, whole lines and a footer, every plan line appears on exactly one page, and the
 * work lines follow the plans on pages of their own under their heading.
 */
function dashboardSummaryPages(
  plans: readonly DashboardPlan[],
  work?: DashboardWork,
  view: NowView = emptyNowView,
): string[] {
  const workBlock = workRows(work)
  if (
    plans.length === 0 &&
    workBlock.length === 0 &&
    view.blocks.length === 0 &&
    view.failures.length === 0 &&
    view.watch.kind === "off" &&
    view.state === "idle"
  ) {
    return [NO_PLANS_TEXT]
  }
  const header = summaryHeader(plans, view)
  const views = dependencyViews(plans)
  const lines = plans.map((plan, index) => planLine(plan, views[index]))
  const workLines = workBlock.map((row) => printableExcerpt(row, MAX_PLAN_LINE_CHARACTERS))
  let workTitle = ""
  if (work !== undefined) {
    workTitle = workHeader(work)
  }
  const whole = [...lines]
  if (workLines.length > 0) {
    whole.push(workTitle, ...workLines)
  }
  if (
    HEADER_RESERVE + whole.reduce((size, line) => size + 1 + line.length, 0) <=
    MAX_COMMAND_TEXT_CHARS
  ) {
    return [[header, ...whole].join("\n")]
  }
  const planRanges = pageRanges(lines)
  const workOpening = [header, workTitle].join("\n")
  const workRanges = pageRanges(workLines, `\n${workTitle}`)
  const pages = planRanges.length + workRanges.length
  return [
    ...planRanges.map(([first, end], index) =>
      [
        header,
        ...lines.slice(first, end),
        pageFooter("Plans", [first + 1, end], { total: plans.length, page: index + 1, pages }),
      ].join("\n"),
    ),
    ...workRanges.map(([first, end], index) =>
      [
        workOpening,
        ...workLines.slice(first, end),
        pageFooter("Work", [first + 1, end], {
          total: workLines.length,
          page: planRanges.length + index + 1,
          pages,
        }),
      ].join("\n"),
    ),
  ]
}

export {
  dashboardSummaryPages,
  MAX_PLAN_TITLE_CHARACTERS,
  NO_PLANS_TEXT,
  planCauses,
  SUMMARY_SEPARATOR,
}
