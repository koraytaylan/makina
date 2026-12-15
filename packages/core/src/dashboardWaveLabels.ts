import type { WaveRow } from "./dashboardWaveTypes.ts"
import { displayWidth, truncateLabel } from "./displayWidth.ts"

const REASON_LABEL_LIMIT = 80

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

export { chartBarTail, truncateReason }
