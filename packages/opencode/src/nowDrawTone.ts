/**
 * The colors and marks the run panel gives the Now view's tones, agent states and row marks. The view
 * chooses the words; the panel chooses these: work takes the stage's own color, waiting for a person
 * and a repair the warning color, a failure the error color, finished work the success color and what
 * has not begun the muted one.
 */

import type { NowAgent, NowMark, NowTone } from "@makina/core/nowViewTypes.ts"
import { RUN_TASK_MARKS } from "@makina/core/runTaskView.ts"
import { type Drawing, type Hue, type Piece, piece } from "./nowDrawText.ts"
import { stageHue } from "./taskStageDraw.ts"

/** The marks of a tone's heading and of the other states the view names. */
const MARKS = {
  needs: "◎",
  repair: "↻",
  queued: "⧗",
  stopped: "‖",
  left: "⊘",
  waiting: "◎",
  running: "●",
  watching: "○",
  current: "●",
  pending: "○",
} as const

/** The color of a tone; work takes the color of `stage` when the panel knows it, else the accent. */
function toneHue(tone: NowTone, stage?: string): Hue {
  if (tone === "failed") {
    return "error"
  }
  if (tone === "wait" || tone === "repair") {
    return "warning"
  }
  return (stage !== undefined && stageHue(stage)) || "accent"
}

/** The mark that heads a card of `tone`: the spinner for work, `◎` for a wait, `↻` for a repair, `✗` for a failure. */
function toneMark(tone: NowTone, drawing: Drawing): string {
  if (tone === "failed") {
    return RUN_TASK_MARKS.failed.icon
  }
  if (tone === "wait") {
    return MARKS.needs
  }
  if (tone === "repair") {
    return MARKS.repair
  }
  return drawing.spinner
}

/** The mark of an agent row, in the color of its state; a running one takes the card's `hue`. */
function agentMark(agent: NowAgent, drawing: Drawing, hue: Hue): Piece {
  if (agent.state === "running" && agent.tag === "fresh") {
    return piece(MARKS.repair, "warning")
  }
  switch (agent.state) {
    case "running":
      return piece(drawing.spinner, hue)
    case "done":
      return piece(RUN_TASK_MARKS.done.icon, "success")
    case "queued":
      return piece(MARKS.queued, "warning")
    case "failed":
      return piece(RUN_TASK_MARKS.failed.icon, "error")
    case "stopped":
      return piece(MARKS.stopped, "warning")
    default:
      return piece(MARKS.pending, "muted", { dim: true })
  }
}

/** The color of an agent's note: its state's color, so a queued gate and a failed one stand out. */
function agentNoteHue(agent: NowAgent, hue: Hue): Hue {
  switch (agent.state) {
    case "running":
      if (agent.tag === "fresh") {
        return "warning"
      }
      return hue
    case "queued":
      return "warning"
    case "failed":
      return "error"
    default:
      return "muted"
  }
}

/** The mark of a row of a list, in the color of what it says. */
function rowMark(mark: NowMark, drawing: Drawing): Piece {
  switch (mark) {
    case "running":
      return piece(drawing.spinner, "accent")
    case "done":
      return piece(RUN_TASK_MARKS.done.icon, "success")
    case "failed":
      return piece(RUN_TASK_MARKS.failed.icon, "error")
    case "stopped":
      return piece(RUN_TASK_MARKS.stopped.icon, "warning")
    case "left":
      return piece(MARKS.left, "warning")
    case "waiting":
      return piece(MARKS.waiting, "muted")
    default:
      return piece(RUN_TASK_MARKS.todo.icon, "muted", { dim: true })
  }
}

export { agentMark, agentNoteHue, MARKS, rowMark, toneHue, toneMark }
