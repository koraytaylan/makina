/** How a run's summary is shaped for the transcript, whose rows hold one line each. */

import { MAX_TRANSCRIPT_LINE_CHARACTERS } from "./modSupport.ts"

/**
 * Most lines of a summary the transcript shows: the summary payload is bounded in bytes, not lines,
 * so a summary of many short lines shows its first ones and counts the rest on its last line.
 */
const MAX_SUMMARY_LINES = 200
/** Separates a summary's lines where they share one transcript row. */
const SUMMARY_LINE_SEPARATOR = " · "

/**
 * The transcript lines of a summary: its nonblank lines in order, at most MAX_SUMMARY_LINES, the last
 * of them then counting the lines left out.
 */
function summaryLines(text: string): string[] {
  const lines = text.split("\n").filter((line) => line.trim() !== "")
  if (lines.length <= MAX_SUMMARY_LINES) {
    return lines
  }
  const shown = lines.slice(0, MAX_SUMMARY_LINES - 1)
  return [...shown, `...and ${lines.length - shown.length} more lines of the summary`]
}

/**
 * The rows that show a summary's lines: as many lines as fit one transcript row, joined, then the
 * next row. A row is one line on the transcript and each carries the plugin's name, so a summary
 * written line by line repeats that name on every line.
 */
function summaryRows(lines: readonly string[]): string[] {
  const rows: string[] = []
  for (const line of lines) {
    const joined = `${rows.at(-1) ?? ""}${SUMMARY_LINE_SEPARATOR}${line}`
    if (rows.length > 0 && joined.length <= MAX_TRANSCRIPT_LINE_CHARACTERS) {
      rows[rows.length - 1] = joined
    } else {
      rows.push(line)
    }
  }
  return rows
}

export { MAX_SUMMARY_LINES, summaryLines, summaryRows }
