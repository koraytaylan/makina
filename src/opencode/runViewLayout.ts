/**
 * How the OpenCode run view fits the columns it is given. The host's sidebar is a fixed
 * narrow column while a session panel is a wide, resizable pane, and the view measures
 * itself rather than knowing which it is in: every choice below is made from the content
 * width and the real display width of the text to place, never from a fixed breakpoint.
 */

import { displayWidth } from "../dashboardWaveLabels.ts"

/** Columns the view leaves empty at each side of its content. */
const RUN_VIEW_PADDING = 1

/**
 * Content columns assumed before the first measurement arrives: what the host's fixed-width
 * sidebar leaves for a slot once its own padding and the view's are taken off.
 */
const FALLBACK_CONTENT_WIDTH = 33

/** Narrowest the progress bar is drawn, whatever the width. */
const BAR_MIN_WIDTH = 8
/** Widest the progress bar grows; a longer bar adds nothing to read. */
const BAR_MAX_WIDTH = 48
/** Columns a card's border and padding take from its content: two border cells and a pad each side. */
const CARD_CHROME = 4
/** Columns between two parts placed on one line. */
const PART_GAP = 2
/** Longest the stage-and-plan text is assumed to need when judging whether it can share a line. */
const STAGE_TEXT_BUDGET = 24
/** Fewest columns a task's title keeps before a row gives up its detail. */
const ROW_TITLE_MIN_WIDTH = 12

/**
 * Where a running task's parts go: `inline` puts stage, track and totals on one line,
 * `stacked` gives the stage a line and puts track and totals together on the next, and
 * `tall` also gives the totals a line of their own.
 */
type CardShape = "inline" | "stacked" | "tall"

/** The content columns of a view measured `measured` columns wide, or the fallback before it is measured. */
function runViewContentWidth(measured: number): number {
  if (!(measured > 0)) {
    return FALLBACK_CONTENT_WIDTH
  }
  return Math.max(0, Math.floor(measured) - 2 * RUN_VIEW_PADDING)
}

/** The progress bar's width: what is left beside its counter text, kept between the bar's bounds. */
function progressBarWidth(content: number, suffix: string): number {
  return Math.min(BAR_MAX_WIDTH, Math.max(BAR_MIN_WIDTH, content - displayWidth(suffix)))
}

/** The width of parts of the given widths placed side by side with a gap between each, skipping an empty one. */
function lineWidth(widths: readonly number[]): number {
  const present = widths.filter((width) => width > 0)
  return present.reduce((sum, width) => sum + width, 0) + PART_GAP * Math.max(0, present.length - 1)
}

/** The shape a card takes when its content is `inner` columns wide. */
function cardShape(
  inner: number,
  parts: { readonly stage: string; readonly track: string; readonly totals: string },
): CardShape {
  const track = displayWidth(parts.track)
  const totals = displayWidth(parts.totals)
  const stage = Math.min(STAGE_TEXT_BUDGET, displayWidth(parts.stage))
  if (lineWidth([stage, track, totals]) <= inner) {
    return "inline"
  }
  if (lineWidth([track, totals]) <= inner) {
    return "stacked"
  }
  return "tall"
}

/**
 * The richest of `variants` (listed richest first) that fits beside `lead` in `width`
 * columns while leaving the title its minimum, or the empty string when none does.
 */
function rowDetail(width: number, lead: string, variants: readonly string[]): string {
  const room = width - displayWidth(lead) - ROW_TITLE_MIN_WIDTH - PART_GAP
  return variants.find((variant) => displayWidth(variant) <= room) ?? ""
}

export type { CardShape }
export {
  CARD_CHROME,
  cardShape,
  progressBarWidth,
  RUN_VIEW_PADDING,
  rowDetail,
  runViewContentWidth,
}
