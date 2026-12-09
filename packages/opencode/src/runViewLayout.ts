/**
 * How the OpenCode run view fits the columns it is given. The run panel is a resizable
 * pane that the person may drag narrow or wide, and the view measures itself: every choice
 * is made from the content width and the real display width of the text to place, never
 * from a breakpoint other than the one narrow rule below.
 */

import { displayWidth } from "@makina/core/dashboardWaveLabels.ts"

/** Columns the view leaves empty at each side of its content. */
const RUN_VIEW_PADDING = 1

/** Content columns assumed before the first measurement arrives: a narrow panel's worth. */
const FALLBACK_CONTENT_WIDTH = 33

/** Content columns under which the view names only the current step and cards drop their track and totals. */
const NARROW_WIDTH = 44

/** Narrowest the progress bar is drawn, whatever the width. */
const BAR_MIN_WIDTH = 8

/** Columns a card's border and padding take from its content: two border cells and a pad each side. */
const CARD_CHROME = 4

/** The content columns of a view measured `measured` columns wide, or the fallback before it is measured. */
function runViewContentWidth(measured: number): number {
  if (!(measured > 0)) {
    return FALLBACK_CONTENT_WIDTH
  }
  return Math.max(0, Math.floor(measured) - 2 * RUN_VIEW_PADDING)
}

/** Whether a view `content` columns wide follows the narrow rules. */
function isNarrow(content: number): boolean {
  return content < NARROW_WIDTH
}

/** The progress bar's width: all that is left beside its counter text, and never narrower than its minimum. */
function progressBarWidth(content: number, suffix: string): number {
  return Math.max(BAR_MIN_WIDTH, content - displayWidth(suffix))
}

export { CARD_CHROME, isNarrow, progressBarWidth, RUN_VIEW_PADDING, runViewContentWidth }
