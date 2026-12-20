/**
 * Terminal display-column width and grapheme-aware truncation shared across hosts and dashboard views.
 */

const ELLIPSIS = "…"
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" })

/** Columns a wide grapheme takes. */
const WIDE_COLUMNS = 2
/** A grapheme with nothing to draw: controls, and clusters made only of combining or format characters. */
const ZERO_WIDTH = /^(?:\p{Cc}|[\p{Mn}\p{Me}\p{Cf}])+$/u
/** A grapheme drawn two columns wide: CJK and fullwidth forms, Hangul, and emoji. */
const WIDE =
  /^(?:[\u1100-\u115F\u2E80-\u303E\u3041-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA000-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]|\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F|[\u{20000}-\u{3FFFD}])/u

/**
 * Terminal display columns of `value`: wide (CJK, emoji) graphemes count two, combining marks zero.
 * It reads no `Bun` global because the Claude Code mod runs in a runtime that has none.
 */
function displayWidth(value: string): number {
  let width = 0
  for (const { segment } of graphemes.segment(value)) {
    if (WIDE.test(segment)) {
      width += WIDE_COLUMNS
    } else if (!ZERO_WIDTH.test(segment)) {
      width += 1
    }
  }
  return width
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
