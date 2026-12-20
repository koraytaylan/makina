/** The tracker's work as the headless summary lines it: the heading and a row for each item, from the work the dashboard loaded. */

import type { DashboardWork } from "@makina/core/dashboardWork.ts"
import { workListingNote } from "@makina/core/nowViewText.ts"
import { paneText } from "./paneFields.ts"

/** The trailing separator a selection that is empty leaves. */
const TRAILING_COLON = /: $/u

/** The work section's title: the tracker and the work its settings select, empty when the plans are the source. */
function workHeading(work?: DashboardWork): string {
  if (work === undefined) {
    return ""
  }
  const title = paneText(`${work.service}: ${work.selection}`.replace(TRAILING_COLON, ""))
  const partial = workListingNote(work)
  return [title, partial].filter(Boolean).join("\n")
}

/** One item's row: its key, where makina has it and its title, with the cause of a block or failed close. */
function itemRow(item: DashboardWork["items"][number]): string {
  let note = ""
  if (item.cause !== undefined) {
    note = ` (${item.cause})`
  }
  return paneText(`${item.key} · ${item.state} · ${item.title}${note}`)
}

/** The work rows: a line saying why the tracker could not be read in full first, then each item, then the count left out. */
function workRows(work?: DashboardWork): string[] {
  if (work === undefined) {
    return []
  }
  const rows = work.items.map(itemRow)
  if (work.more > 0) {
    let more = "more"
    if (work.nextPage !== undefined) {
      more = "more known"
    }
    rows.push(paneText(`+${work.more} ${more} in ${work.service}`))
  }
  if (work.error !== undefined) {
    return [paneText(`Cannot read ${work.service} in full: ${work.error}`), ...rows]
  }
  if (rows.length === 0 && work.nextPage !== undefined) {
    return [`No matching ${work.service} items on the pages checked.`]
  }
  if (rows.length === 0) {
    return [paneText(`No open ${work.service} items match the settings.`)]
  }
  return rows
}

export { workHeading, workRows }
