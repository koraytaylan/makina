/**
 * The lines the run panel draws for a row of a list in the Now view: its mark, tag and label at left,
 * what it says at right (its reference, note, clock and tokens, the richest that leaves its label room),
 * its dim detail line and, under it, its url. The row's actions are drawn apart (`./nowDrawCommand.ts`),
 * since a press on one of them is not a press on the row.
 */

import { displayWidth } from "@makina/core/dashboardWaveLabels.ts"
import type { NowRow } from "@makina/core/nowViewTypes.ts"
import {
  cutPieces,
  type Drawing,
  type DrawLine,
  drawLine,
  type Hue,
  LINE_GAP,
  type Piece,
  piece,
} from "./nowDrawText.ts"
import { rowMark } from "./nowDrawTone.ts"

/** Fewest columns a row's label keeps before it gives up the parts at its right. */
const ROW_LABEL_MIN_WIDTH = 12

/** The indent of a row's detail, url and actions: under its label, after its mark. */
const ROW_INDENT = "  "

/** Between the parts at a row's right. */
const PART_GAP = "  "
const STATS_SEPARATOR = " · "

/** The color of a row's label: faint while the work has not begun, plain otherwise. */
function labelHue(row: NowRow): Hue {
  if (row.mark === "pending") {
    return "muted"
  }
  return "text"
}

/** The parts a row says at its right, richest first: reference, note and clock and tokens, then fewer. */
function rightVariants(row: NowRow): string[] {
  const stats = [row.clock, row.tokens].filter((part) => part !== undefined).join(STATS_SEPARATOR)
  const full = [row.ref, row.note, stats]
  const variants = [full, [row.note, stats], [row.note], []].map((parts) =>
    parts.filter((part) => part !== undefined && part !== "").join(PART_GAP),
  )
  return variants.filter((text, index) => variants.indexOf(text) === index)
}

/** The richest right-hand text that leaves the label its room, or none. */
function rightPieces(row: NowRow, leftWidth: number, drawing: Drawing): Piece[] | undefined {
  const room = drawing.width - Math.min(leftWidth, ROW_LABEL_MIN_WIDTH) - LINE_GAP
  const fitting = rightVariants(row).find((text) => displayWidth(text) <= room)
  if (fitting === undefined || fitting === "") {
    return undefined
  }
  return [piece(fitting, "muted")]
}

/** A row of a list: its main line, then its detail and its url, each cut at its end. */
function rowLines(row: NowRow, drawing: Drawing): DrawLine[] {
  const left: Piece[] = [rowMark(row.mark, drawing), piece(" ", "text")]
  if (row.tag !== undefined) {
    left.push(piece(`${row.tag} `, "text", { bold: true }))
  }
  left.push(piece(row.label, labelHue(row)))
  const leftWidth = left.reduce((sum, entry) => sum + displayWidth(entry.text), 0)
  const lines = [drawLine(drawing.width, left, rightPieces(row, leftWidth, drawing))]
  if (row.detail !== undefined) {
    lines.push({
      left: cutPieces([piece(`${ROW_INDENT}${row.detail}`, "muted")], drawing.width),
    })
  }
  if (row.url !== undefined) {
    lines.push({
      left: cutPieces([piece(`${ROW_INDENT}${row.url}`, "muted", { dim: true })], drawing.width),
    })
  }
  return lines
}

export { ROW_INDENT, rowLines }
