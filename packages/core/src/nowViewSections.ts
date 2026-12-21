/** The sections of the Now view: a heading with its count over cards or rows, within the view's bounds. */

import { MAX_NOW_ROWS, NOW_NOTE_CHARACTERS, NOW_TITLE_CHARACTERS } from "./nowViewBounds.ts"
import type { NowIntake } from "./nowViewInputs.ts"
import { itemLabel, oneLine } from "./nowViewText.ts"
import type { NowCard, NowRow, NowSection, NowSectionId } from "./nowViewTypes.ts"
import type { StoredWorkCard } from "./workCards.ts"

/** The heading of each section. */
const SECTION_TITLES: Readonly<Record<NowSectionId, string>> = {
  "needs-you": "NEEDS YOU",
  working: "WORKING",
  verification: "VERIFICATION AT LAST SAVE",
  plan: "THE PLAN",
  "up-next": "UP NEXT",
  "after-repair": "AFTER THE REPAIR",
  failed: "FAILED",
  "not-started": "NOT STARTED",
  planning: "BEING PLANNED",
  waiting: "WAITING ON OTHERS",
  done: "DONE",
  "left-out": "LEFT OUT",
  "also-waiting": "ALSO WAITING FOR YOU",
  parked: "STOPPED BY YOU",
  blocked: "BLOCKED",
  "for-watch": "WAITING FOR THE WATCH",
  next: "UP NEXT",
  "manual-start": "AVAILABLE TO START MANUALLY",
  included: "ALSO INCLUDED",
  questions: "QUESTIONS FOR YOU",
}

/** What a left-out row says when its record kept no reason. */
const NO_LEFT_REASON = "left out of the work"

/** A sub-item left out of an item's work: its key, its title when a card knows it, and its reason. */
interface LeftEntry {
  readonly key: string
  readonly title?: string
  readonly reason?: string
}

/** The section of `cards`, none when there are none. */
function cardsSection(id: NowSectionId, cards: readonly NowCard[]): NowSection[] {
  if (cards.length === 0) {
    return []
  }
  return [{ kind: "cards", id, title: SECTION_TITLES[id], count: cards.length, more: 0, cards }]
}

/** The section of `rows`, none when there are none; past the bound the rest are counted, not listed. */
function rowsSection(
  id: NowSectionId,
  rows: readonly NowRow[],
  limit = MAX_NOW_ROWS,
  omitted = 0,
): NowSection[] {
  if (rows.length === 0) {
    return []
  }
  return [
    {
      kind: "rows",
      id,
      title: SECTION_TITLES[id],
      count: rows.length + omitted,
      more: omitted + Math.max(0, rows.length - limit),
      rows: rows.slice(0, limit),
    },
  ]
}

/** The sub-items left out of an item, from its record and, for the titles, the card of its reading. */
function leftEntries(
  record: Pick<NowIntake, "left" | "leftReasons"> | undefined,
  card: StoredWorkCard | undefined,
): LeftEntry[] {
  const fromCard = new Map((card?.left ?? []).map((entry) => [entry.key, entry]))
  const kept = new Map((record?.leftReasons ?? []).map((entry) => [entry.key, entry]))
  const keys = new Set([...(record?.left ?? []), ...fromCard.keys()])
  return [...keys].map((key) => {
    const entry = fromCard.get(key)
    const title = kept.get(key)?.title ?? entry?.title
    const reason = entry?.reason ?? kept.get(key)?.reason
    return {
      key,
      ...(title !== undefined && title !== "" && { title }),
      ...(reason !== undefined && { reason }),
    }
  })
}

/** The rows of the sub-items an item's work leaves out, each with its reason, owned by `item`. */
function leftRows(left: readonly LeftEntry[], item: string): NowRow[] {
  return left.map((entry) => {
    let label = itemLabel(entry.key)
    if (entry.title !== undefined) {
      label = `${label} ${oneLine(entry.title, NOW_TITLE_CHARACTERS)}`
    }
    return {
      id: `left:${item}:${entry.key}`,
      mark: "left",
      label,
      detail: oneLine(entry.reason ?? NO_LEFT_REASON, NOW_NOTE_CHARACTERS),
      item,
      actions: [],
    }
  })
}

export type { LeftEntry }
export { cardsSection, leftEntries, leftRows, rowsSection, SECTION_TITLES }
