/** The small parts of the Now view around its blocks: the watch, the idle view, the hint, the band and the state word. */

import { WATCH_COMMAND_TEXT, WATCH_STATUS_ARGUMENT } from "./commandText.ts"
import { NOW_NOTE_CHARACTERS } from "./nowViewBounds.ts"
import type { NowDraft } from "./nowViewContext.ts"
import { ageOfMs, dotted, itemLabel, lowerFirst, oneLine } from "./nowViewText.ts"
import type { NowBand, NowBlock, NowIdle, NowState, NowWatch } from "./nowViewTypes.ts"
import type { WatchView } from "./watchView.ts"

/** The invented sentences around the blocks. */
const WATCH_OFF = "The watch is off."
const WATCH_RESUMES = "The watch was on and resumes when the host starts."
const AUTO_LINE = "Auto mode is on: it starts the next plan by itself."

/** The hints that depend on the state alone. */
const STATE_HINTS: Readonly<Record<"repairing" | "watching" | "auto", string>> = {
  repairing: "Nothing needs you during a repair.",
  watching: "New work starts by itself.",
  auto: "The next plan starts by itself.",
}

/** The watch as the view says it, with the selection the settings name. */
function watchOf(view: WatchView, selection: string, now: number): NowWatch {
  switch (view.kind) {
    case "off":
      return { kind: "off", text: "" }
    case "resumes":
      return { kind: "resumes", text: WATCH_RESUMES }
    case "unverified":
      return {
        kind: "unverified",
        text: oneLine(`The watch cannot be verified: ${view.cause}`, NOW_NOTE_CHARACTERS),
      }
    case "unreadable":
      return {
        kind: "unreadable",
        text: oneLine(`The watch cannot be read: ${view.cause}`, NOW_NOTE_CHARACTERS),
      }
    default: {
      let target = selection
      if (view.item !== undefined) {
        target = itemLabel(view.item)
      }
      let next: string | undefined
      if (view.nextLookAt !== undefined) {
        next = `next look in ${ageOfMs(Math.max(0, view.nextLookAt - now))}`
      }
      let current: string | undefined
      if (view.now !== undefined) {
        current = oneLine(view.now, NOW_NOTE_CHARACTERS)
      }
      return {
        kind: "on",
        text: dotted([`Watching ${target}`, current, next]),
        ...(view.last !== undefined && {
          last: `Last: ${oneLine(view.last, NOW_NOTE_CHARACTERS)}`,
        }),
      }
    }
  }
}

/** What the view says when nothing is running: auto mode's line, else the watch's, then what the watch last did. */
function idleOf(watch: NowWatch, auto: boolean): NowIdle {
  const lines: string[] = []
  if (auto) {
    lines.push(AUTO_LINE)
  }
  if (watch.kind !== "off") {
    lines.push(watch.text)
  } else if (!auto) {
    lines.push(WATCH_OFF)
  }
  if (watch.last !== undefined) {
    lines.push(watch.last)
  }
  return { headline: "Nothing is running.", lines }
}

/** The header word: what a person most needs to know about the blocks held, else the watch, else auto mode. */
function stateOf(
  blocks: readonly NowBlock[],
  overflowing: boolean,
  watch: NowWatch,
  auto: boolean,
): NowState {
  if (overflowing || blocks.some((block) => block.state === "needs you")) {
    return "needs you"
  }
  for (const state of ["repairing", "working", "in review"] as const) {
    if (
      blocks.some(
        (block) => block.state === state && (state !== "working" || block.waits === undefined),
      )
    ) {
      return state
    }
  }
  if (watch.kind === "on") {
    return "watching"
  }
  if (auto) {
    return "auto"
  }
  return "idle"
}

/** Whether a block offers an action: its first card does, or a row of its lists does. */
function offersAction(block: NowBlock): boolean {
  return block.sections.some((section) => {
    if (section.kind === "cards") {
      return (section.cards[0]?.actions.length ?? 0) > 0
    }
    return section.rows.some((row) => row.actions.length > 0)
  })
}

/** Whether a block has a card that names a task, which a press opens the log of. */
function namesTask(block: NowBlock): boolean {
  return block.sections.some(
    (section) => section.kind === "cards" && section.cards.some((card) => card.task !== undefined),
  )
}

/** The hint of the idle view, by what the watch is. */
function idleHint(watch: NowWatch): string {
  if (watch.kind === "resumes") {
    return "The watch resumes when the host starts."
  }
  if (watch.kind === "unverified" || watch.kind === "unreadable") {
    return `Check the watch: /${WATCH_COMMAND_TEXT.name} ${WATCH_STATUS_ARGUMENT}.`
  }
  return "Start a plan, or turn on the watch."
}

/** The hint under a view held in review, by whether the watch looks at the request. */
function reviewHint(watch: NowWatch): string {
  if (watch.kind === "on") {
    return "Nothing needs you until the request is merged."
  }
  return "After the request is merged, check it here or start the watch."
}

/** The one line under the view, told from what the view shows and not from its state word alone. */
function hintOf(state: NowState, blocks: readonly NowBlock[], watch: NowWatch): string {
  const waiting = blocks.find((block) => block.waits !== undefined)
  if (waiting !== undefined && (state === "idle" || state === "watching" || state === "auto")) {
    return `Nothing is running: ${waiting.waits}.`
  }
  if (state === "auto" && (watch.kind === "unverified" || watch.kind === "unreadable")) {
    return idleHint(watch)
  }
  switch (state) {
    case "needs you": {
      const first = blocks.find((block) => block.state === "needs you")
      if (first !== undefined && offersAction(first)) {
        return "Choose an action to continue."
      }
      return "Follow what the block says to continue."
    }
    case "working":
      if (blocks.some(namesTask)) {
        return "Press a task to open its log."
      }
      return "Nothing needs you."
    case "in review":
      return reviewHint(watch)
    case "idle":
      return idleHint(watch)
    default:
      return STATE_HINTS[state]
  }
}

/** The subject as the band says it: the item's label, then its title. */
function subjectText(block: NowBlock): string {
  const { label, title } = block.subject
  if (label === undefined) {
    return title
  }
  return `${label} ${title}`
}

/** The first block as a line for a status band. */
function bandOf(first: NowDraft | undefined): NowBand | undefined {
  if (first === undefined) {
    return undefined
  }
  const { block } = first
  let text = block.sentence
  const [section] = block.sections
  if (block.state === "needs you" && section?.kind === "cards") {
    text = `needs you: ${lowerFirst(section.cards[0]?.title ?? block.headline)}`
  } else if (block.progress !== undefined && block.progress.working > 0) {
    text = `${block.progress.working} working`
  }
  return {
    subject: subjectText(block),
    step: block.rail.steps[block.rail.current] ?? "implement",
    tone: block.rail.tone,
    text,
    ...(block.progress !== undefined && {
      progress: {
        counter: block.progress.counter,
        tally: block.progress.tally,
        working: block.progress.working,
      },
    }),
  }
}

export { AUTO_LINE, bandOf, hintOf, idleOf, stateOf, watchOf }
