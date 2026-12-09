/**
 * The lines the run panel draws for the head of the Now view and for each block's subject, rail,
 * sentence and progress bar. Pure over the view's own words: the panel adds only marks, colors and
 * the narrow form, which keeps the rail's segments but names only the current step.
 */

import { displayWidth } from "@makina/core/dashboardWaveLabels.ts"
import type {
  NowBlock,
  NowProgress,
  NowRail,
  NowSection,
  NowState,
  NowView,
} from "@makina/core/nowViewTypes.ts"
import { RUN_TASK_MARKS, type RunTaskTally } from "@makina/core/runTaskView.ts"
import {
  type Drawing,
  type DrawLine,
  drawLine,
  type Hue,
  LINE_GAP,
  type Piece,
  padded,
  piece,
} from "./nowDrawText.ts"
import { MARKS, toneHue } from "./nowDrawTone.ts"
import { progressBarWidth } from "./runViewLayout.ts"

/** The cells of a rail's bar: heavy for the steps reached, light for those still ahead. */
const RAIL_REACHED_CELL = "━"
const RAIL_PENDING_CELL = "─"

/** The separator inside a line of the view's words. */
const SEPARATOR = " · "

/** The product's name, drawn at the left of the header. */
const PRODUCT_NAME = "⬢ Makina"

/** The mark and color of the header's state word, from the state and whether a failure needs the person. */
function stateStyle(
  state: NowState,
  failed: boolean,
  drawing: Drawing,
): { mark: string; hue: Hue } {
  switch (state) {
    case "working":
      return { mark: drawing.spinner, hue: "accent" }
    case "needs you":
      if (failed) {
        return { mark: RUN_TASK_MARKS.failed.icon, hue: "error" }
      }
      return { mark: MARKS.needs, hue: "warning" }
    case "repairing":
      return { mark: MARKS.repair, hue: "warning" }
    case "in review":
      return { mark: MARKS.waiting, hue: "info" }
    case "watching":
    case "auto":
      return { mark: MARKS.watching, hue: "muted" }
    default:
      return { mark: MARKS.watching, hue: "muted" }
  }
}

/** The header: the product's name at left and the view's state word, in its tone, at right. */
function headerLine(view: NowView, drawing: Drawing): DrawLine {
  const failed = view.blocks.some(
    (block) => block.state === "needs you" && block.rail.tone === "failed",
  )
  const style = stateStyle(view.state, failed, drawing)
  return drawLine(
    drawing.width,
    [piece(PRODUCT_NAME, "accent", { bold: true })],
    [piece(`${style.mark} ${view.state}`, style.hue, { bold: true })],
  )
}

/** The subject of a block: its label and bold title at left, its source or plan dim at right. */
function subjectLine(block: NowBlock, drawing: Drawing): DrawLine {
  const { label, title, aside } = block.subject
  const left: Piece[] = []
  if (label !== undefined) {
    left.push(piece(`${label} `, "muted"))
  }
  left.push(piece(title, "text", { bold: true }))
  let right: Piece[] | undefined
  if (aside !== undefined) {
    right = [piece(aside, "muted")]
  }
  return drawLine(drawing.width, left, right)
}

/** The width of each step's cell: its name, a gap and an equal share of what is left, or none when they do not fit. */
function railCells(width: number, steps: readonly string[]): number[] | undefined {
  const needs = steps.map((step) => displayWidth(step) + LINE_GAP)
  const spare = width - needs.reduce((sum, need) => sum + need, 0)
  if (spare < 0) {
    return undefined
  }
  const share = Math.floor(spare / steps.length)
  const extra = spare % steps.length
  return needs.map((need, index) => {
    if (index < extra) {
      return need + share + 1
    }
    return need + share
  })
}

/** The bar of one step's cell: reached steps in the success color, the current one in the tone's, the rest faint. */
function railBar(rail: NowRail, index: number, cell: number): Piece {
  const step = rail.steps[index] ?? ""
  const bar = cell - LINE_GAP
  if (index < rail.current) {
    return piece(`${RAIL_REACHED_CELL.repeat(bar)} `, "success")
  }
  if (index === rail.current) {
    return piece(`${RAIL_REACHED_CELL.repeat(bar)} `, toneHue(rail.tone, step), { bold: true })
  }
  return piece(`${RAIL_PENDING_CELL.repeat(bar)} `, "muted", { dim: true })
}

/** The name of one step's cell, bold when current and faint while ahead. */
function railName(rail: NowRail, index: number, cell: number): Piece {
  const name = padded(rail.steps[index] ?? "", cell)
  if (index === rail.current) {
    return piece(name, "text", { bold: true })
  }
  if (index < rail.current) {
    return piece(name, "muted")
  }
  return piece(name, "muted", { dim: true })
}

/**
 * A block's rail: a bar of one segment per step with every step's name under it, the current one
 * lit; where the names do not fit, or under the narrow width, the segments alone and one line that
 * names the current step and its place, as `implement · step 3 of 6`.
 */
function railLines(rail: NowRail, drawing: Drawing): DrawLine[] {
  const cells = railCells(drawing.width, rail.steps)
  if (cells !== undefined && !drawing.narrow) {
    const indexes = cells.map((_, index) => index)
    return [
      { left: indexes.map((index) => railBar(rail, index, cells[index] ?? LINE_GAP + 1)) },
      { left: indexes.map((index) => railName(rail, index, cells[index] ?? LINE_GAP + 1)) },
    ]
  }
  const cell = Math.max(LINE_GAP + 1, Math.floor((drawing.width + LINE_GAP) / rail.steps.length))
  const bars = rail.steps.map((_, index) => railBar(rail, index, cell))
  const step = rail.steps[rail.current] ?? ""
  return [
    { left: bars },
    drawLine(drawing.width, [
      piece(step, toneHue(rail.tone, step), { bold: true }),
      piece(`${SEPARATOR}step ${rail.current + 1} of ${rail.steps.length}`, "muted"),
    ]),
  ]
}

/** Whether a headline only repeats the rail's current step, as `Implementing` repeats `implement`. */
function repeatsStep(headline: string, step: string): boolean {
  return step !== "" && headline.toLowerCase().startsWith(step.toLowerCase())
}

/** The sentence under a rail: the headline in its tone, the sentence after it and the clock at right. */
function sentenceLine(block: NowBlock, drawing: Drawing): DrawLine {
  const step = block.rail.steps[block.rail.current] ?? ""
  const left: Piece[] = []
  if (!(drawing.narrow && repeatsStep(block.headline, step))) {
    left.push(piece(block.headline, toneHue(block.rail.tone, step), { bold: true }))
    left.push(piece(" ", "text"))
  }
  left.push(piece(block.sentence, "text"))
  let right: Piece[] | undefined
  if (block.clock !== undefined) {
    right = [piece(block.clock, "muted")]
  }
  return drawLine(drawing.width, left, right)
}

/** What a progress bar is drawn from: its tally, its width, and the counter and tokens at its right. */
interface ProgressDraw {
  readonly tally: RunTaskTally
  readonly barWidth: number
  readonly right: readonly Piece[]
}

/** The progress of a block: a bar filling the width its counter leaves, with the counter and, when wide, the tokens. */
function progressDraw(progress: NowProgress, drawing: Drawing): ProgressDraw {
  let text = progress.counter
  if (!drawing.narrow && progress.tokens !== undefined) {
    text = `${text}${SEPARATOR}Σ ${progress.tokens}`
  }
  return {
    tally: progress.tally,
    barWidth: progressBarWidth(drawing.width, ` ${text}`),
    right: [piece(text, "muted")],
  }
}

/** A section's heading: its title in capitals with its count dim after it. */
function headingLine(section: NowSection, drawing: Drawing): DrawLine {
  return drawLine(drawing.width, [
    piece(section.title, "text", { bold: true }),
    piece(` ${section.count}`, "muted", { dim: true }),
  ])
}

export type { ProgressDraw }
export { headerLine, headingLine, progressDraw, railLines, sentenceLine, subjectLine }
