/**
 * What the OpenCode dashboard shows of the tracker's work: a count for the header and a markdown page
 * for the detail pane. Pure over the loaded work, whose text is the tracker's own and so is escaped
 * before it is read as markdown.
 */

import { countOf } from "@makina/core/countText.ts"
import type { DashboardWork } from "@makina/core/dashboardWork.ts"
import { workListingNote } from "@makina/core/nowViewText.ts"

/** The characters markdown reads as syntax, which a tracker's text must not carry into the page. */
const MARKDOWN_SYNTAX = /[\\`*_{}[\]()#+\-.!|<>~&]/gu

/** `text` with every markdown syntax character escaped, so it reads as the plain words it is. */
function plainMarkdown(text: string): string {
  return text.replace(MARKDOWN_SYNTAX, "\\$&")
}

/** The header's note on the tracker's work: the tracker and how many items are listed, empty when the plans are the source. */
function workHeaderNote(work?: DashboardWork): string {
  if (work === undefined) {
    return ""
  }
  if (work.refresh !== undefined) {
    return work.refresh
  }
  if (work.error !== undefined && work.items.length === 0) {
    return `${work.service}: unreadable`
  }
  let noun = "item"
  if (work.nextPage !== undefined) {
    noun = "known item"
  }
  return `${work.service}: ${countOf(work.items.length + work.more, noun)}`
}

/** One item's bullet: its key and where makina has it, its title, and the cause of a block or failed close. */
function itemLine(item: DashboardWork["items"][number]): string {
  let line = `- **${plainMarkdown(item.key)}** · ${item.state} · ${plainMarkdown(item.title)}`
  if (item.cause !== undefined) {
    line += ` — ${plainMarkdown(item.cause)}`
  }
  if (item.plans !== undefined) {
    line += ` → ${item.plans.map(plainMarkdown).join(", ")}`
  }
  return line
}

/** The detail page of the tracker's work, or the line saying the plans are the source. */
function workMarkdown(work?: DashboardWork): string {
  if (work === undefined) {
    return "# Work\n\nThe settings take work from the approved plans, so there is no tracker to list."
  }
  const lines = [`# Work from ${plainMarkdown(work.service)}`, plainMarkdown(work.selection)]
  if (work.refresh !== undefined) {
    lines.push(plainMarkdown(work.refresh))
  }
  if (work.error !== undefined) {
    lines.push(
      `**Cannot read ${plainMarkdown(work.service)} in full:** ${plainMarkdown(work.error)}`,
    )
  }
  const partial = workListingNote(work)
  if (partial !== undefined) {
    lines.push(plainMarkdown(partial))
  } else if (work.items.length === 0 && work.error === undefined && work.refresh === undefined) {
    lines.push("No open items match the settings.")
  }
  lines.push(...work.items.map(itemLine))
  if (work.more > 0) {
    let more = `+${work.more} more`
    if (partial !== undefined) {
      more += " known"
    }
    lines.push(`${more} in ${plainMarkdown(work.service)}`)
  }
  return lines.join("\n\n")
}

export { plainMarkdown, workHeaderNote, workMarkdown }
