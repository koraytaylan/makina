/**
 * The plan rows the Claude Code mod holds for the dashboard pane. The pane model names the engine's
 * rows by digest; rows the mod already holds under that digest cost no request, and any others are
 * read page by page. A sequence that goes stale leaves the rows held before, whose old digest makes
 * the next refresh try again.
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
interface HeldPlans {
  readonly digest: string
  readonly rows: readonly PanePlan[]
}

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

/**
 * The rows the mod should hold for `index`: `held` when it is already those rows or a page went
 * stale, else the whole list, read one page after the other. Each read adds at least one row, so a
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
  const rows: PanePlan[] = []
  return repeatSequentially(async () => {
    if (rows.length === index.total) {
      return { digest: index.digest, rows }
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
