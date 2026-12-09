/**
 * The lines the run panel draws inside a card of the Now view: a head line, a meta line, the track as
 * words with marks, one row per agent, the cause wrapped and up to two log lines. Under the narrow
 * width a card drops its track and totals and never its agent rows.
 */

import { displayWidth } from "@makina/core/dashboardWaveLabels.ts"
import type { NowAgent, NowCard, NowTrackStep } from "@makina/core/nowViewTypes.ts"
import { RUN_TASK_MARKS } from "@makina/core/runTaskView.ts"
import {
  cutPieces,
  type Drawing,
  type DrawLine,
  drawLine,
  type Hue,
  type Piece,
  padded,
  piece,
  wrapText,
} from "./nowDrawText.ts"
import { agentMark, agentNoteHue, MARKS, toneHue, toneMark } from "./nowDrawTone.ts"

/** The most lines a card's cause is wrapped to. */
const MAX_CAUSE_LINES = 4

/** The widest the names of a card's agents are padded to, wide and narrow. */
const AGENT_NAME_WIDTH = 14
const NARROW_AGENT_NAME_WIDTH = 10

/** Between two agent columns, and between two steps of a track. */
const COLUMN_GAP = "  "
const SEPARATOR = " · "

/** The mark of a track step and the color and weight of its name. */
function trackPieces(step: NowTrackStep, hue: Hue): Piece[] {
  switch (step.state) {
    case "done":
      return [piece(`${step.name} `, "muted"), piece(RUN_TASK_MARKS.done.icon, "success")]
    case "current":
      return [piece(`${step.name} `, hue, { bold: true }), piece(MARKS.current, hue)]
    case "failed":
      return [
        piece(`${step.name} `, "error", { bold: true }),
        piece(RUN_TASK_MARKS.failed.icon, "error"),
      ]
    default:
      return [
        piece(`${step.name} `, "muted", { dim: true }),
        piece(MARKS.pending, "muted", { dim: true }),
      ]
  }
}

/** A card's track as words with marks: `develop ✓  gates ✓  review ●  land ○`. */
function trackLine(track: readonly NowTrackStep[], hue: Hue, drawing: Drawing): DrawLine {
  const pieces = track.flatMap((step, index) => {
    const entry = trackPieces(step, hue)
    if (index === 0) {
      return entry
    }
    return [piece(COLUMN_GAP, "text"), ...entry]
  })
  return drawLine(drawing.width, pieces)
}

/** The head of a card: its mark, tag and bold title with its sub-title dim, and its clock at right. */
function headLine(card: NowCard, hue: Hue, drawing: Drawing): DrawLine {
  const left: Piece[] = [piece(`${toneMark(card.tone, drawing)} `, hue)]
  if (card.tag !== undefined) {
    left.push(piece(`${card.tag} `, "text", { bold: true }))
  }
  left.push(piece(card.title, "text", { bold: true }))
  const sub = [card.ref, card.subtitle].filter((part) => part !== undefined).join(" ")
  if (!drawing.narrow && sub !== "") {
    left.push(piece(` ${sub}`, "muted"))
  }
  let right: Piece[] | undefined
  if (card.clock !== undefined) {
    right = [piece(card.clock, "muted")]
  }
  return drawLine(drawing.width, left, right)
}

/** What a card has spent in all: its run time and tokens after `Σ`, none when it has neither. */
function totalsText(card: NowCard): string {
  const parts = [card.elapsed, card.tokens].filter((part) => part !== undefined)
  if (parts.length === 0) {
    return ""
  }
  return `Σ ${parts.join(SEPARATOR)}`
}

/** The meta line of a card: its stage in its tone, who works it dim, and its totals at right. */
function metaLine(card: NowCard, hue: Hue, drawing: Drawing): DrawLine {
  const left: Piece[] = [piece(card.stage, hue, { bold: true })]
  if (card.who !== undefined) {
    left.push(piece(`${SEPARATOR}${card.who}`, "muted"))
  }
  const totals = totalsText(card)
  if (drawing.narrow || totals === "") {
    return drawLine(drawing.width, left)
  }
  return drawLine(drawing.width, left, [piece(totals, "muted")])
}

/** One agent of a card: its mark, its name padded to the column, its note in its state's color and its clock at right. */
function agentLine(agent: NowAgent, hue: Hue, nameWidth: number, drawing: Drawing): DrawLine {
  const left: Piece[] = [
    agentMark(agent, drawing, hue),
    piece(" ", "text"),
    piece(padded(agent.name, nameWidth), "text"),
  ]
  if (agent.note !== undefined) {
    left.push(piece(`${COLUMN_GAP}${agent.note}`, agentNoteHue(agent, hue)))
  }
  let right: Piece[] | undefined
  if (agent.clock !== undefined) {
    right = [piece(agent.clock, "muted")]
  }
  return drawLine(drawing.width, left, right)
}

/** The agent rows of a card, then how many more it holds and does not list. */
function agentLines(card: NowCard, hue: Hue, drawing: Drawing): DrawLine[] {
  let limit = AGENT_NAME_WIDTH
  if (drawing.narrow) {
    limit = NARROW_AGENT_NAME_WIDTH
  }
  const nameWidth = Math.min(limit, Math.max(0, ...card.agents.map((a) => displayWidth(a.name))))
  const lines = card.agents.map((agent) => agentLine(agent, hue, nameWidth, drawing))
  if (card.moreAgents > 0) {
    lines.push(drawLine(drawing.width, [piece(`+${card.moreAgents} more`, "muted", { dim: true })]))
  }
  return lines
}

/** The cause of a card, wrapped to its width. */
function causeLines(card: NowCard, drawing: Drawing): DrawLine[] {
  if (card.cause === undefined) {
    return []
  }
  let hue: Hue = "text"
  if (card.tone === "wait") {
    hue = "muted"
  }
  return wrapText(card.cause, drawing.width, MAX_CAUSE_LINES).map((line) => ({
    left: [piece(line, hue)],
  }))
}

/** The log lines of a card, dim, each cut to the width. */
function logLines(card: NowCard, drawing: Drawing): DrawLine[] {
  return card.log.map((line) => ({
    left: cutPieces([piece(line, "muted", { dim: true })], drawing.width),
  }))
}

/** The border color and the lines inside a card of `drawing.width` columns. */
interface CardDraw {
  readonly hue: Hue
  readonly lines: readonly DrawLine[]
}

/** Everything a card draws inside its border. */
function cardDraw(card: NowCard, drawing: Drawing): CardDraw {
  const hue = toneHue(card.tone, card.stage)
  const lines: DrawLine[] = [headLine(card, hue, drawing), metaLine(card, hue, drawing)]
  if (!drawing.narrow && card.track !== undefined && card.track.length > 0) {
    lines.push(trackLine(card.track, hue, drawing))
  }
  lines.push(
    ...agentLines(card, hue, drawing),
    ...causeLines(card, drawing),
    ...logLines(card, drawing),
  )
  return { hue, lines }
}

export type { CardDraw }
export { cardDraw }
