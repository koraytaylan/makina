import type { WaveRow } from "./dashboardWaveTypes.ts"

const REASON_LABEL_LIMIT = 80
const ELLIPSIS = "…"
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" })

/** Terminal display columns of `value`: wide (CJK, emoji) graphemes count two, combining marks zero. */
function displayWidth(value: string): number {
  return Bun.stringWidth(value)
}

const ELLIPSIS_WIDTH = displayWidth(ELLIPSIS)

/**
 * Fit `value` into `limit` terminal columns with the sidebar's exact ellipsis
 * policy. Width is measured in display columns and the cut falls on a grapheme
 * boundary, so wide characters never overflow the column and no grapheme is
 * split; a nonpositive limit yields the empty string.
 */
function truncateLabel(value: string, limit: number): string {
  const budget = Math.max(0, Math.floor(limit))
  if (displayWidth(value) <= budget) {
    return value
  }
  if (budget < ELLIPSIS_WIDTH) {
    return ""
  }
  const room = budget - ELLIPSIS_WIDTH
  let kept = ""
  let width = 0
  for (const { segment } of graphemes.segment(value)) {
    const segmentWidth = displayWidth(segment)
    if (width + segmentWidth > room) {
      break
    }
    kept += segment
    width += segmentWidth
  }
  return `${kept}${ELLIPSIS}`
}

/** Right-pad `value` with spaces to exactly `width` display columns (never shortening it). */
function padLabel(value: string, width: number): string {
  return value + " ".repeat(Math.max(0, width - displayWidth(value)))
}

/**
 * The part of a chart row drawn after its label: alignment spaces measured from
 * the label's actual display width, then the glyph run, so the bar starts at
 * its absolute column whatever characters the label contains.
 */
function chartBarTail(row: Pick<WaveRow, "label" | "barOffset" | "glyphs">): string {
  if (!row.glyphs) {
    return ""
  }
  return " ".repeat(Math.max(0, row.barOffset - displayWidth(row.label))) + row.glyphs
}

/** Shorten a stop or failure cause identically on every TUI surface. */
function truncateReason(reason: string): string {
  return truncateLabel(reason, REASON_LABEL_LIMIT)
}

export { chartBarTail, displayWidth, padLabel, truncateLabel, truncateReason }
