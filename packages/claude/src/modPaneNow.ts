/**
 * The Now view the Claude Code mod holds for the dashboard pane. The pane model names the engine's
 * fragments by digest; a view the mod already holds under that digest costs no request, and any other
 * is read page by page, each page held to the digest and to the place it starts, and put together
 * only when all of it came (`paneNowAssemble.ts`). A sequence that goes stale leaves the view held
 * before, whose old digest makes the next refresh try again, so a page of an older view is never mixed
 * into a newer one.
 */

import { REPEAT, repeatSequentially } from "../../core/src/sequential.ts"
import type { CommandOutcome } from "./modSupport.ts"
import { assemblePaneNow, type PaneNow } from "./paneNowAssemble.ts"
import {
  type PaneNowFragment,
  type PaneNowHead,
  type PaneNowPage,
  paneNowRequest,
  parsePaneNowPage,
} from "./paneNowModel.ts"

/** The Now view the mod holds and the digest that names it; none before the first read. */
interface HeldNow {
  readonly digest: string
  readonly now: PaneNow | undefined
}

/** What the mod holds before any read; no digest equals it. */
const NO_HELD_NOW: HeldNow = { digest: "", now: undefined }

/** The failure detail of a Now page that is not the data it should be. */
const PANE_NOW_UNREADABLE_TEXT = "the Makina engine sent a view that cannot be read"

/** The line a first read shows when the view changed between its pages; the next refresh reads it again. */
const PANE_NOW_CHANGED_TEXT =
  "The view changed while it was read; it is read again on the next refresh"

/** Reads one page, or says why it could not be read. */
async function readNowPage(
  request: (args: string) => Promise<CommandOutcome>,
  digest: string,
  start: number,
): Promise<PaneNowPage | string> {
  const outcome = await request(paneNowRequest(digest, start))
  if (!outcome.ok) {
    return outcome.text
  }
  return parsePaneNowPage(outcome.text) ?? PANE_NOW_UNREADABLE_TEXT
}

/** Whether a page moves the sequence on from `start`: same view, more fragments, none past the total. */
function pageAdvances(page: PaneNowPage, head: PaneNowHead, start: number): boolean {
  return (
    page.digest === head.digest &&
    page.start === start &&
    page.fragments.length > 0 &&
    start + page.fragments.length <= head.total
  )
}

/** What a read whose page went stale comes to: the view held before, or on a first read the line saying so. */
function staleRead(held: HeldNow): HeldNow | string {
  if (held.now === undefined) {
    return PANE_NOW_CHANGED_TEXT
  }
  return held
}

/** The view the fragments make, held under the head's digest, or the failure's text. */
function assembled(head: PaneNowHead, fragments: readonly PaneNowFragment[]): HeldNow | string {
  const now = assemblePaneNow(head, fragments)
  if (now === undefined) {
    return PANE_NOW_UNREADABLE_TEXT
  }
  return { digest: head.digest, now }
}

/**
 * The view the mod should hold for `head`: `held` when it is already that view, else the whole view,
 * read one page after the other. Each read adds at least one fragment, so a sequence makes at most
 * `total` requests. A page that went stale leaves `held`, or says so on a first read; a refused or
 * unreadable page is the failure's text.
 */
function readNow(
  request: (args: string) => Promise<CommandOutcome>,
  head: PaneNowHead,
  held: HeldNow,
): Promise<HeldNow | string> {
  if (head.digest === held.digest && held.now !== undefined) {
    return Promise.resolve(held)
  }
  const fragments: PaneNowFragment[] = []
  return repeatSequentially(async () => {
    if (fragments.length === head.total) {
      return assembled(head, fragments)
    }
    const page = await readNowPage(request, head.digest, fragments.length)
    if (typeof page === "string") {
      return page
    }
    if (!pageAdvances(page, head, fragments.length)) {
      return staleRead(held)
    }
    fragments.push(...page.fragments)
    return REPEAT
  })
}

export type { HeldNow }
export { NO_HELD_NOW, PANE_NOW_CHANGED_TEXT, PANE_NOW_UNREADABLE_TEXT, readNow }
