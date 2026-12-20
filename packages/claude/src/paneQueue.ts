/** The tracker's Queue tab, cut to the pane's bounded item list and wire head. */
import type { NowViewInputs } from "@makina/core/nowViewInputs.ts"
import { itemLabel, workListingNote } from "@makina/core/nowViewText.ts"
import {
  MAX_PANE_QUEUE_ITEMS,
  MAX_PANE_QUEUE_LEFT,
  type PaneQueueHead,
  type PaneQueueItem,
} from "./paneNowModel.ts"

/** The colon and blank a selection that is empty leaves at the end of the tracker's heading. */
const TRAILING_COLON = /: $/u

/** The line of one sub-item an item's work left out: its key and title, and why. */
function leftLine(key: string, title: string | undefined, reason: string | undefined): string {
  let label = itemLabel(key)
  if (title !== undefined && title !== "") {
    label = `${label} ${title}`
  }
  return `${label}: ${reason ?? "left out of the work"}`
}

/** The left-out lines of one item's record: each sub-item with its reason, the rest counted. */
function leftLines(inputs: NowViewInputs, key: string): string[] {
  const record = inputs.intake.find((entry) => entry.key === key)
  const kept = new Map((record?.leftReasons ?? []).map((entry) => [entry.key, entry]))
  const lines = (record?.left ?? []).map((left) =>
    leftLine(left, kept.get(left)?.title, kept.get(left)?.reason),
  )
  if (lines.length <= MAX_PANE_QUEUE_LEFT) {
    return lines
  }
  const shown = lines.slice(0, MAX_PANE_QUEUE_LEFT - 1)
  return [...shown, `+${lines.length - shown.length} more left out`]
}

/** The tracker's heading: its service and the work the settings select, empty when the plans are the source. */
function queueTitle(inputs: NowViewInputs): string {
  const { work } = inputs
  if (work === undefined) {
    return ""
  }
  return `${work.service}: ${work.selection}`.replace(TRAILING_COLON, "")
}

/** What the Queue tab says besides its items: a pending refresh, a failure or an empty list. */
function queueNote(inputs: NowViewInputs): string | undefined {
  const { work } = inputs
  if (work === undefined) {
    return undefined
  }
  if (work.error !== undefined) {
    return `Cannot read ${work.service} in full: ${work.error}`
  }
  const partial = workListingNote(work)
  if (partial !== undefined) {
    return partial
  }
  if (work.items.length === 0 && work.refresh === undefined) {
    return `No open ${work.service} items match the settings.`
  }
  return work.refresh
}

/** The Queue tab: its head and one item for each open item of the tracker, up to the bound. */
function queueOf(inputs: NowViewInputs): { head: PaneQueueHead; items: PaneQueueItem[] } {
  const { work } = inputs
  const listed = work?.items.slice(0, MAX_PANE_QUEUE_ITEMS) ?? []
  const note = queueNote(inputs)
  const more = (work?.more ?? 0) + Math.max(0, (work?.items.length ?? 0) - listed.length)
  return {
    head: {
      title: queueTitle(inputs),
      more,
      ...(work?.nextPage !== undefined && { nextPage: work.nextPage }),
      ...(note !== undefined && { note }),
    },
    items: listed.map((item) => ({
      key: item.key,
      state: item.state,
      title: item.title,
      ...(item.cause !== undefined && { cause: item.cause }),
      left: leftLines(inputs, item.key),
    })),
  }
}

export { queueOf }
