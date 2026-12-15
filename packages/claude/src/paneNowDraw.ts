/**
 * What the Now tab draws in Claude Code's own theme: the color of each tone and state, the mark of each
 * agent and row, the words of the rail and the track, and the width arithmetic that fits a line. The
 * words come final from the core's view; only colors and marks are chosen here, and the colors are
 * Claude Code theme keys, so they follow the person's theme. Pure, so the mod can load it.
 */

import { padLabel } from "../../core/src/displayWidth.ts"
import type {
  NowAgent,
  NowMark,
  NowState,
  NowTone,
  NowTrackStep,
} from "../../core/src/nowViewTypes.ts"
import { runTaskSpinnerFrame } from "../../core/src/runTaskView.ts"
import { SUBTLE_COLOR, stageColor, truncate } from "./paneDraw.ts"

/** The body width under which the rail names only its current step and a card drops its track and totals. */
const NARROW_COLUMNS = 44

/** The cells a card's border and padding take off its body. */
const CARD_GAPS = 4

/** A mark and the theme color it is drawn in. */
interface Glyph {
  readonly glyph: string
  readonly color: string
}

/** The theme color of each tone: work keeps the color of its stage where it has one. */
const TONE_COLORS: Readonly<Record<NowTone, string>> = {
  work: "suggestion",
  wait: "warning",
  repair: "claude",
  failed: "error",
}

/** The header's mark, label and color per state; a mark that is absent is the spinner. */
const STATE_STYLES: Readonly<Record<NowState, { readonly mark?: string; readonly color: string }>> =
  {
    "needs you": { mark: "◎", color: "warning" },
    repairing: { color: "claude" },
    working: { color: "suggestion" },
    watching: { mark: "○", color: SUBTLE_COLOR },
    auto: { mark: "○", color: SUBTLE_COLOR },
    "in review": { mark: "◌", color: "autoAccept" },
    idle: { mark: "○", color: SUBTLE_COLOR },
  }

/** The mark of a card's head by tone; a working or repairing card shows the spinner. */
const CARD_MARKS: Readonly<Record<NowTone, string | undefined>> = {
  work: undefined,
  wait: "◎",
  repair: undefined,
  failed: "✗",
}

const ROW_MARKS: Readonly<Record<Exclude<NowMark, "running">, Glyph>> = {
  pending: { glyph: "○", color: SUBTLE_COLOR },
  done: { glyph: "✓", color: "success" },
  failed: { glyph: "✗", color: "error" },
  stopped: { glyph: "‖", color: "warning" },
  left: { glyph: "⊘", color: "warning" },
  waiting: { glyph: "◎", color: SUBTLE_COLOR },
}

const AGENT_MARKS: Readonly<Record<Exclude<NowAgent["state"], "running">, Glyph>> = {
  queued: { glyph: "⧗", color: "warning" },
  done: { glyph: "✓", color: "success" },
  failed: { glyph: "✗", color: "error" },
  stopped: { glyph: "‖", color: "warning" },
  next: { glyph: "○", color: SUBTLE_COLOR },
}

const TRACK_MARKS: Readonly<Record<NowTrackStep["state"], string>> = {
  done: "✓",
  current: "●",
  pending: "○",
  failed: "✗",
}

/** The color of a tone's text. */
function toneColor(tone: NowTone): string {
  return TONE_COLORS[tone]
}

/** The color of a card's border and stage word: the stage's own while it works, else its tone's. */
function cardColor(tone: NowTone, stage: string): string {
  if (tone === "work") {
    return stageColor(stage)
  }
  return TONE_COLORS[tone]
}

/** The mark of a card's head: its tone's, or the spinner while it works. */
function cardMark(tone: NowTone, frame: number): string {
  return CARD_MARKS[tone] ?? runTaskSpinnerFrame(frame)
}

/** The mark and color of the header's state word; `failed` says the first block needs the person to look at a failure. */
function stateMark(
  state: NowState,
  failed: boolean,
  frame: number,
): { readonly mark: string; readonly color: string } {
  if (state === "needs you" && failed) {
    return { mark: "✗", color: "error" }
  }
  const style = STATE_STYLES[state]
  return { mark: style.mark ?? runTaskSpinnerFrame(frame), color: style.color }
}

/** The mark and color of a list row. */
function rowGlyph(mark: NowMark, frame: number): Glyph {
  if (mark === "running") {
    return { glyph: runTaskSpinnerFrame(frame), color: "suggestion" }
  }
  return ROW_MARKS[mark]
}

/** The mark and color of an agent row: a fresh reader that replaced one shows `↻`, a running one the spinner. */
function agentGlyph(agent: NowAgent, frame: number): Glyph {
  if (agent.state === "running") {
    if (agent.tag === "fresh") {
      return { glyph: "↻", color: "warning" }
    }
    return { glyph: runTaskSpinnerFrame(frame), color: "suggestion" }
  }
  return AGENT_MARKS[agent.state]
}

/** The color of an agent's note: its state's, so a running agent's note is lit and a queued one's warns. */
function agentNoteColor(agent: NowAgent): string | undefined {
  if (agent.state === "running") {
    if (agent.tag === "fresh") {
      return "warning"
    }
    return "suggestion"
  }
  if (agent.state === "queued") {
    return "warning"
  }
  if (agent.state === "failed") {
    return "error"
  }
  return undefined
}

/** One step of a card's track as its words and mark, and the color the words are drawn in. */
function trackWord(
  step: NowTrackStep,
  color: string,
): { readonly text: string; readonly color: string | undefined; readonly weight?: "bold" } {
  const text = `${step.name} ${TRACK_MARKS[step.state]}`
  if (step.state === "done") {
    return { text, color: "success" }
  }
  if (step.state === "current") {
    return { text, color, weight: "bold" }
  }
  if (step.state === "failed") {
    return { text, color: "error" }
  }
  return { text, color: undefined }
}

/** The parts present, joined by the dot the view separates a line's parts with. */
function dotted(parts: readonly (string | undefined)[]): string {
  return parts.filter((part) => part !== undefined && part !== "").join(" · ")
}

/** `text` after a blank, or nothing when there is none. */
function spaced(text: string): string {
  if (text === "") {
    return ""
  }
  return ` ${text}`
}

/** `text` after a dot, or nothing when there is none. */
function afterDot(text: string): string {
  if (text === "") {
    return ""
  }
  return ` · ${text}`
}

/** The totals of a card or a task as the view says them: its total time with the sigma, then its spend. */
function totalsText(elapsed: string | undefined, tokens: string | undefined): string {
  let time: string | undefined
  if (elapsed !== undefined) {
    time = `Σ ${elapsed}`
  }
  return dotted([time, tokens])
}

/** `text` padded with blanks to `width` display columns, or cut to it. */
function padded(text: string, width: number): string {
  return padLabel(truncate(text, width), width)
}

/** How many cells each of `count` segments takes in `columns`, one blank between each pair. */
function segmentWidth(columns: number, count: number): number {
  return Math.max(1, Math.floor((columns - (count - 1)) / Math.max(1, count)))
}

export type { Glyph }
export {
  afterDot,
  agentGlyph,
  agentNoteColor,
  CARD_GAPS,
  cardColor,
  cardMark,
  dotted,
  NARROW_COLUMNS,
  padded,
  rowGlyph,
  segmentWidth,
  spaced,
  stateMark,
  toneColor,
  totalsText,
  trackWord,
}
