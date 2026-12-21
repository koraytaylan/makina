/**
 * The plan rows the Claude Code mod holds for the dashboard pane. The pane model names the engine's
 * rows by digest; rows the mod already holds under that digest cost no request, and any others are
 * updated from live metrics or read page by page. A stale sequence leaves the prior rows held
 * under their old digest so the next refresh tries again.
 */

import { REPEAT, repeatSequentially } from "../../core/src/sequential.ts"
import type { CommandOutcome } from "./modSupport.ts"
import {
  type PanePlan,
  type PanePlanIndex,
  type PanePlanPage,
  panePlansRequest,
  parsePanePlanPage,
} from "./panePlanModel.ts"

/** The plan rows the mod holds and the digest that names them. */
type HeldPlans = Pick<PanePlanIndex, "digest" | "rows" | "live">

/** What the mod holds before any read; no digest equals it. */
const NO_HELD_PLANS: HeldPlans = { digest: "", rows: [] }

/** The failure detail of an engine reply that is not the data it should be. */
const PANE_DATA_UNREADABLE_TEXT = "the Makina engine sent dashboard data that cannot be read"

/** Reads one page, or says why it could not be read. */
async function readPlanPage(
  request: (args: string) => Promise<CommandOutcome>,
  digest: string,
  start: number,
): Promise<PanePlanPage | string> {
  const outcome = await request(panePlansRequest(digest, start))
  if (!outcome.ok) {
    return outcome.text
  }
  return parsePanePlanPage(outcome.text) ?? PANE_DATA_UNREADABLE_TEXT
}

/** Whether a page moves the sequence on from `start`: same list, more rows, none past the total. */
function pageAdvances(page: PanePlanPage, index: PanePlanIndex, start: number): boolean {
  return (
    page.digest === index.digest &&
    page.start === start &&
    page.rows.length > 0 &&
    start + page.rows.length <= index.total
  )
}

/** Apply a complete set of metrics only to the same ordered list and live positions. */
function updatedPlans(index: PanePlanIndex, held: HeldPlans): HeldPlans | undefined {
  const { live, digest } = index
  const previous = held.live
  if (
    live === undefined ||
    previous?.base !== live.base ||
    held.rows.length !== index.total ||
    previous.metrics.length !== live.metrics.length ||
    !live.metrics.every((metric, position) => metric.index === previous.metrics[position].index)
  ) {
    return undefined
  }
  const rows = [...held.rows]
  for (const { index: position, elapsed, progress, tokens } of live.metrics) {
    rows[position] = { ...rows[position], elapsed, progress, tokens }
  }
  return { digest, rows, live }
}

/**
 * Reuse held rows, update their live metrics or read the whole list one page after the other.
 * A stale page leaves the held rows untouched. Each read adds at least one row, so a
 * sequence makes at most `total` requests. A refused or unreadable page is the failure's text.
 */
function readPlanRows(
  request: (args: string) => Promise<CommandOutcome>,
  index: PanePlanIndex,
  held: HeldPlans,
): Promise<HeldPlans | string> {
  if (index.digest === held.digest) {
    return Promise.resolve(held)
  }
  const updated = updatedPlans(index, held)
  if (updated !== undefined) {
    return Promise.resolve(updated)
  }
  const rows: PanePlan[] = []
  return repeatSequentially(async () => {
    if (rows.length === index.total) {
      return { digest: index.digest, rows, live: index.live }
    }
    const page = await readPlanPage(request, index.digest, rows.length)
    if (typeof page === "string") {
      return page
    }
    if (!pageAdvances(page, index, rows.length)) {
      return held
    }
    rows.push(...page.rows)
    return REPEAT
  })
}

export type { HeldPlans }
export { NO_HELD_PLANS, PANE_DATA_UNREADABLE_TEXT, readPlanRows }
