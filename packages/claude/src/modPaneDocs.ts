/**
 * The Claude Code mod's read of one plan's documents for the dashboard pane's plan tab: the lines of
 * every document, read page by page and held under the digest that names them, so documents that did not
 * change cost one page request per refresh.
 */

import { type HeldLines, readHeldLines, requestPage } from "./modPanePages.ts"
import type { CommandOutcome } from "./modSupport.ts"
import {
  type PanePlanDocLine,
  panePlanDocRequest,
  parsePanePlanDocPage,
} from "./panePlanDocModel.ts"

/** The line a plan's tab shows when the Makina engine sends a page that is not one. */
const PANE_PLAN_DOCS_UNREADABLE_TEXT = "the Makina engine sent plan documents that cannot be read"

/** The line a plan's tab shows when its documents changed between the pages that read them. */
const PANE_PLAN_DOCS_CHANGED_TEXT =
  "The plan documents changed while they were read; they are read again on the next refresh"

/** A plan whose tab is open: its slug. */
interface PanePlanRef {
  readonly plan: string
}

/** A plan's documents as they were last read whole, under the digest that names them. */
type HeldDocs = HeldLines<PanePlanDocLine>

/** A plan's documents, read page after page from the first line, or the reason they could not be read. */
function readPlanDocs(
  request: (args: string) => Promise<CommandOutcome>,
  ref: PanePlanRef,
  held: HeldDocs | string | undefined,
): Promise<HeldDocs | string> {
  return readHeldLines(
    (start) =>
      requestPage(request, {
        args: panePlanDocRequest({ ...ref, start }),
        parse: parsePanePlanDocPage,
        start,
        unreadable: PANE_PLAN_DOCS_UNREADABLE_TEXT,
      }),
    held,
    PANE_PLAN_DOCS_CHANGED_TEXT,
    "documents",
  )
}

export type { HeldDocs, PanePlanRef }
export { PANE_PLAN_DOCS_CHANGED_TEXT, PANE_PLAN_DOCS_UNREADABLE_TEXT, readPlanDocs }
