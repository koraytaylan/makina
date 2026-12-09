/** The small parts of the Now view around its blocks: the watch, the idle view, the hint, the band and the state word. */
import { NOW_NOTE_CHARACTERS } from "./nowViewBounds.ts"
import type { NowDraft } from "./nowViewContext.ts"
import { ageOfMs, dotted, itemLabel, lowerFirst, oneLine } from "./nowViewText.ts"
import type { NowBand, NowBlock, NowIdle, NowState, NowWatch } from "./nowViewTypes.ts"
import type { WatchView } from "./watchView.ts"

/** The invented sentences around the blocks. */
const WATCH_OFF = "The watch is off."
const WATCH_RESUMES = "The watch was on and resumes when the host starts."
const HINTS: Readonly<Record<NowState, string>> = {
  "needs you": "Choose an action to continue.",
  repairing: "Nothing needs you; the run resumes when the repair passes.",
  working: "Press a task to open its log.",
  "in review": "Nothing needs you until the review comes back.",
  watching: "New work starts by itself.",
  idle: "Start a plan, or turn on the watch.",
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

/** What the view says when nothing is running. */
function idleOf(watch: NowWatch): NowIdle {
  const lines: string[] = []
  if (watch.kind === "off") {
    lines.push(WATCH_OFF)
  } else {
    lines.push(watch.text)
  }
  if (watch.last !== undefined) {
    lines.push(watch.last)
  }
  return { headline: "Nothing is running.", lines }
}

/** The header word: what a person most needs to know about the blocks held, else the watch. */
function stateOf(blocks: readonly NowBlock[], overflowing: boolean, watch: NowWatch): NowState {
  if (overflowing || blocks.some((block) => block.state === "needs you")) {
    return "needs you"
  }
  for (const state of ["repairing", "working", "in review"] as const) {
    if (blocks.some((block) => block.state === state)) {
      return state
    }
  }
  if (watch.kind === "on") {
    return "watching"
  }
  return "idle"
}

/** The one line under the view. */
function hintOf(state: NowState): string {
  return HINTS[state]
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

export { bandOf, hintOf, idleOf, stateOf, watchOf }
