/**
 * The plain text arithmetic of the OpenCode run panel's drawing of the Now view: a line is its pieces
 * of colored text, already cut to the columns it has, so no line wraps and a wide glyph or a CJK title
 * never breaks one. Pure: the components only place what these return.
 */

import { displayWidth, truncateLabel } from "@makina/core/dashboardWaveLabels.ts"
import type { SidebarPalette } from "./taskStageDraw.ts"

/** The palette entry a piece of text is drawn in. */
type Hue = keyof SidebarPalette

/** A run of text in one color and weight. */
interface Piece {
  readonly text: string
  readonly hue: Hue
  readonly bold?: boolean
  readonly dim?: boolean
}

/** One line: its text from the left and, when it has one, its value placed at the right. */
interface DrawLine {
  readonly left: readonly Piece[]
  readonly right?: readonly Piece[]
}

/** What every line builder is given: the columns of the line and the spinner's frame. */
interface Drawing {
  readonly width: number
  readonly narrow: boolean
  readonly spinner: string
}

/** Columns between a line's text and its value. */
const LINE_GAP = 1

/** Fewest columns a line's text keeps before its value gives way. */
const MIN_TEXT_WIDTH = 8

/** The share of a cut failure's width its start keeps, so its end, the reason, has the rest. */
const FAILURE_HEAD_SHARE = 3

/** The graphemes of a text, for a cut that never splits one. */
const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" })

/** A piece of `text` in `hue`; `bold` and `dim` change its weight. */
function piece(text: string, hue: Hue, weight: { bold?: boolean; dim?: boolean } = {}): Piece {
  return { text, hue, ...weight }
}

/** The display columns of `pieces` side by side. */
function piecesWidth(pieces: readonly Piece[] | undefined): number {
  return (pieces ?? []).reduce((sum, entry) => sum + displayWidth(entry.text), 0)
}

/** `pieces` cut to `room` columns, the piece that overflows ending in an ellipsis and the rest dropped. */
function cutPieces(pieces: readonly Piece[], room: number): Piece[] {
  const kept: Piece[] = []
  let left = Math.max(0, room)
  for (const entry of pieces) {
    const width = displayWidth(entry.text)
    if (width <= left) {
      kept.push(entry)
      left -= width
    } else {
      const text = truncateLabel(entry.text, left)
      if (text !== "") {
        kept.push({ ...entry, text })
      }
      break
    }
  }
  return kept
}

/**
 * A line of `width` columns: `left` cut to what its `right` value leaves, or the whole width when the
 * value would leave it fewer than {@link MIN_TEXT_WIDTH} columns, in which case the value gives way.
 */
function drawLine(width: number, left: readonly Piece[], right?: readonly Piece[]): DrawLine {
  const rightWidth = piecesWidth(right)
  if (right === undefined || rightWidth === 0) {
    return { left: cutPieces(left, width) }
  }
  const room = width - rightWidth - LINE_GAP
  if (piecesWidth(left) <= room || room >= MIN_TEXT_WIDTH) {
    return { left: cutPieces(left, room), right }
  }
  return { left: cutPieces(left, width) }
}

/** `text` padded with spaces to exactly `width` display columns, cut when it is wider. */
function padded(text: string, width: number): string {
  const cut = truncateLabel(text, width)
  return cut + " ".repeat(Math.max(0, width - displayWidth(cut)))
}

/**
 * `text` wrapped on its spaces into lines of at most `width` columns, at most `limit` of them; what does
 * not fit ends the last line with an ellipsis. A word wider than a line is cut.
 */
function wrapText(text: string, width: number, limit: number): string[] {
  const lines: string[] = []
  let current = ""
  for (const word of text.split(" ").filter((candidate) => candidate !== "")) {
    const joined = `${current} ${word}`.trim()
    if (displayWidth(joined) <= width) {
      current = joined
    } else {
      if (current !== "") {
        lines.push(current)
      }
      current = truncateLabel(word, width)
    }
  }
  if (current !== "") {
    lines.push(current)
  }
  if (lines.length <= limit) {
    return lines
  }
  const rest = lines.slice(limit - 1).join(" ")
  return [...lines.slice(0, limit - 1), truncateLabel(`${rest} …`, width)]
}

/**
 * `cause` fitted to `width` columns by cutting its middle, so both its start and its end (the reason
 * after a long path) stay; the start gets at most 1 / {@link FAILURE_HEAD_SHARE} of the width.
 */
function middleCut(cause: string, width: number): string {
  if (displayWidth(cause) <= width) {
    return cause
  }
  const head = truncateLabel(cause, Math.floor(width / FAILURE_HEAD_SHARE))
  let tail = ""
  for (const { segment } of [...GRAPHEMES.segment(cause)].reverse()) {
    if (displayWidth(head) + displayWidth(segment + tail) > width) {
      break
    }
    tail = segment + tail
  }
  return `${head}${tail}`
}

/** The separator between a failure line's subject and its cause. */
const FAILURE_SEPARATOR = ": "

/** The columns a cut failure keeps for its cause before its subject gives way. */
const MIN_CAUSE_WIDTH = 8

/**
 * A failure as one line of `width` columns, opening with `makina: `. A failure that fits is shown whole;
 * otherwise its subject (the text up to the first colon, such as a plan's name) stays whole while it
 * leaves the cause {@link MIN_CAUSE_WIDTH} columns, and the cause is cut in the middle.
 */
function failureText(failure: string, width: number): string {
  const lead = "makina: "
  if (displayWidth(lead + failure) <= width) {
    return lead + failure
  }
  const cut = failure.indexOf(FAILURE_SEPARATOR)
  let subject = ""
  if (cut >= 0) {
    subject = failure.slice(0, cut + FAILURE_SEPARATOR.length)
  }
  const subjectText = truncateLabel(subject, Math.max(0, width - lead.length - MIN_CAUSE_WIDTH))
  const used = lead.length + displayWidth(subjectText)
  return lead + subjectText + middleCut(failure.slice(subject.length), width - used)
}

export type { Drawing, DrawLine, Hue, Piece }
export {
  cutPieces,
  drawLine,
  failureText,
  LINE_GAP,
  middleCut,
  padded,
  piece,
  piecesWidth,
  wrapText,
}
