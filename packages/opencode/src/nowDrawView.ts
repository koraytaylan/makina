/**
 * The lines the run panel draws around the Now view's blocks: what could not be read, the rest text
 * when nothing runs, the blocks the view holds and does not list, and the hint under it all. The
 * panel adds only the words of a poll that failed and the text before the first poll settled.
 */

import { STOP_COMMAND_NAME, STOP_EVERY_RUN_TEXT } from "@makina/core/commandText.ts"
import type { NowView } from "@makina/core/nowViewTypes.ts"
import {
  type Drawing,
  type DrawLine,
  failureText,
  type Hue,
  piece,
  wrapText,
} from "./nowDrawText.ts"

/** What the panel says until its first poll has settled, so it never denies a run it has not read. */
const LOADING_MESSAGE = "Loading Makina runs…"

/** The words that open a failed poll's line when the panel still shows an earlier snapshot. */
const REFRESH_FAILED = "refresh failed: "

/** The lines of what could not be read: a failed poll, then each part of the view that could not be read. */
function failureLines(view: NowView | undefined, error: string, width: number): string[] {
  const lines = [...(view?.failures ?? [])]
  if (error !== "" && view !== undefined) {
    lines.unshift(`${REFRESH_FAILED}${error}`)
  }
  if (error !== "" && view === undefined) {
    lines.unshift(error)
  }
  return lines.map((line) => failureText(line, width))
}

/** The most lines a rest line or the hint is wrapped to. */
const MAX_TEXT_LINES = 3

/** `text` wrapped to the width, each line one piece in `hue`. */
function wrapped(text: string, hue: Hue, dim: boolean, drawing: Drawing): DrawLine[] {
  return wrapText(text, drawing.width, MAX_TEXT_LINES).map((line) => ({
    left: [piece(line, hue, { dim })],
  }))
}

/** The rest text of a view with no block: its headline in bold and each line under it, wrapped. */
function idleLines(view: NowView, drawing: Drawing): DrawLine[] {
  if (view.idle === undefined) {
    return []
  }
  return [
    { left: [piece(view.idle.headline, "text", { bold: true })] },
    ...view.idle.lines.flatMap((line) => wrapped(line, "muted", false, drawing)),
  ]
}

/**
 * The line that says auto mode runs, under the header while blocks hold the view; with none the rest
 * text already says it, so it is not drawn twice.
 */
function autoLines(view: NowView, drawing: Drawing): DrawLine[] {
  if (view.auto === undefined || view.idle !== undefined) {
    return []
  }
  return wrapped(view.auto, "muted", false, drawing)
}

/**
 * The watch banner when watch is active or unverified and blocks hold the view; with no blocks, the
 * idle view already draws `watch.text` and `watch.last`.
 */
function watchLines(view: NowView, drawing: Drawing): DrawLine[] {
  if (view.idle !== undefined || view.watch.kind === "off" || view.watch.text === "") {
    return []
  }
  let hue: Hue = "muted"
  if (view.watch.kind === "unverified" || view.watch.kind === "unreadable") {
    hue = "warning"
  }
  const lines = wrapped(view.watch.text, hue, hue === "muted", drawing)
  if (view.watch.last !== undefined) {
    lines.push(...wrapped(view.watch.last, "muted", true, drawing))
  }
  return lines
}

/** How many blocks the view holds and does not list, or none. */
function moreBlocksLine(view: NowView, drawing: Drawing): DrawLine[] {
  if (view.moreBlocks === 0) {
    return []
  }
  return wrapped(`+${view.moreBlocks} more`, "muted", true, drawing)
}

/** The hint under the view, wrapped, or none when the view has none. */
function hintLines(view: NowView, drawing: Drawing): DrawLine[] {
  const parts: string[] = []
  if (view.hint !== "") {
    parts.push(view.hint)
  }
  const running = view.state === "working" || view.state === "repairing"
  if (running && !view.hint.includes(`/${STOP_COMMAND_NAME}`)) {
    parts.push(STOP_EVERY_RUN_TEXT)
  }
  if (parts.length === 0) {
    return []
  }
  return wrapped(parts.join(" · "), "muted", true, drawing)
}

export {
  autoLines,
  failureLines,
  hintLines,
  idleLines,
  LOADING_MESSAGE,
  moreBlocksLine,
  watchLines,
}
