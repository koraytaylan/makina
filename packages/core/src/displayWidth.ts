/**
 * Terminal display-column width and grapheme-aware truncation shared across hosts and dashboard views.
 */

const ELLIPSIS = "…"
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" })

/** Terminal display columns of `value`: wide (CJK, emoji) graphemes count two, combining marks zero. */
function displayWidth(value: string): number {
  return Bun.stringWidth(value)
}

const ELLIPSIS_WIDTH = displayWidth(ELLIPSIS)

/**
 * Fit `value` into `limit` terminal columns with an ellipsis on a grapheme boundary.
 * Wide characters never overflow the budget and no grapheme is split; nonpositive budgets yield "".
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

export { displayWidth, padLabel, truncateLabel }
