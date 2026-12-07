/**
 * The pane's work section: the items the settings' tracker lists, one text row each, under a title
 * that names the tracker and what it selects. Pure, so the mod can load it with the pane model.
 */

import { isPlainRecord } from "../../core/src/record.ts"
import { hasOnlyKeys, isOptionalText, isPaneText } from "./paneFields.ts"

/**
 * The work the settings' tracker lists. A plan-only checkout has none: its title is empty and the
 * pane draws no section.
 */
interface PaneWorkSection {
  readonly title: string
  readonly rows: readonly string[]
  readonly overflow?: string
}

/** Most rows the work section shows; the rest are counted in its overflow line. */
const MAX_PANE_WORK_ROWS = 12

const WORK_SECTION_KEYS: ReadonlySet<string> = new Set(["title", "rows", "overflow"])

/** Parses the work section, or refuses it: a bounded title, capped bounded rows and no unknown key. */
function parseWorkSection(value: unknown): PaneWorkSection | undefined {
  if (!(isPlainRecord(value) && hasOnlyKeys(value, WORK_SECTION_KEYS))) {
    return undefined
  }
  const { title, rows, overflow } = value
  if (
    !(isPaneText(title) && Array.isArray(rows)) ||
    rows.length > MAX_PANE_WORK_ROWS ||
    !rows.every(isPaneText) ||
    !isOptionalText(overflow)
  ) {
    return undefined
  }
  return { title, rows, overflow }
}

export type { PaneWorkSection }
export { MAX_PANE_WORK_ROWS, parseWorkSection }
