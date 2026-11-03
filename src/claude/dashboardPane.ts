/**
 * The dashboard pane's model built from the dashboard data (P5-D1): one plan row per plan, in the
 * same wording the text summary uses, and one run row per plan whose run may still be live. The
 * builder is pure over the loaded plans; the command loads them and sends the encoded model back.
 */

import { SUMMARY_COMMAND_NAME } from "../commandText.ts"
import { type DashboardPlan, executionMayBeLive } from "../dashboard.ts"
import { printableExcerpt } from "../excerpt.ts"
import { formatDuration } from "../progress.ts"
import { formatTokenTotal } from "../tokenUsage.ts"
import {
  countOf,
  NO_PLANS_TEXT,
  planParts,
  SUMMARY_SEPARATOR,
  summaryHeader,
} from "./dashboardSummary.ts"
import {
  MAX_PANE_ROWS,
  PANE_TEXT_CHARACTERS,
  type PaneModel,
  type PaneSection,
} from "./paneModel.ts"

/** The run section's text with no live run; it names the same fact the summary header does. */
const NO_LIVE_RUN_TEXT = "No run is live."

/** The line that counts the rows a section leaves out, pointing at the text summary that lists them. */
function overflowText(hidden: number, noun: string): string {
  return `${countOf(hidden, noun)} not shown; /${SUMMARY_COMMAND_NAME} <page> lists them as text.`
}

/** One section: at most MAX_PANE_ROWS rows, the empty text when there are none, and the count of the rest. */
function section(rows: readonly string[], empty: string, noun: string): PaneSection {
  const shown = rows.slice(0, MAX_PANE_ROWS)
  const hidden = rows.length - shown.length
  const built: { rows: string[]; empty?: string; overflow?: string } = { rows: shown }
  if (shown.length === 0) {
    built.empty = empty
  }
  if (hidden > 0) {
    built.overflow = overflowText(hidden, noun)
  }
  return built
}

/** Pane text is well formed before encoding: a lone surrogate would expand to six characters under JSON. */
function wellFormedRow(text: string): string {
  return text.toWellFormed()
}

/** A plan's row: the summary's own plan line parts, bounded to one pane line. */
function planRow(plan: DashboardPlan): string {
  return wellFormedRow(printableExcerpt(planParts(plan).join(SUMMARY_SEPARATOR), PANE_TEXT_CHARACTERS))
}

/** A live run's row: its slug, run state, progress, and run time and spend once known. */
function runRow(plan: DashboardPlan): string {
  const parts = [plan.slug, `run ${plan.execution}`, `progress ${plan.progress}`]
  if (plan.elapsedMs !== undefined) {
    parts.push(`elapsed ${formatDuration(plan.elapsedMs)}`)
  }
  if (plan.tokens !== undefined) {
    parts.push(formatTokenTotal(plan.tokens))
  }
  return wellFormedRow(printableExcerpt(parts.join(SUMMARY_SEPARATOR), PANE_TEXT_CHARACTERS))
}

/** The pane model of a checkout's loaded plans: the header, the plan rows and the live run rows. */
function dashboardPaneModel(plans: readonly DashboardPlan[]): PaneModel {
  const live = plans.filter((plan) => executionMayBeLive(plan.execution))
  return {
    header: wellFormedRow(printableExcerpt(summaryHeader(plans), PANE_TEXT_CHARACTERS)),
    plans: section(plans.map(planRow), NO_PLANS_TEXT, "plan"),
    runs: section(live.map(runRow), NO_LIVE_RUN_TEXT, "run"),
  }
}

export { dashboardPaneModel, NO_LIVE_RUN_TEXT }
