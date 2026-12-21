/** The watch's own line of the Now view: what it is, its step, its age and next look, and its stop. */

import { NOW_NOTE_CHARACTERS } from "./nowViewBounds.ts"
import { ageOfMs, dotted, itemLabel, oneLine } from "./nowViewText.ts"
import type { NowAction, NowWatch } from "./nowViewTypes.ts"
import type { WatchView } from "./watchView.ts"

const WATCH_RESUMES = "The watch was on and resumes when the host starts."
/** A step younger than this says no age. */
const AGED_STEP_MS = 60_000

/** What a watch that is on does beyond waiting for work: it ends, it implements one item, or it is at a step. */
type WatchPhase = "stopping" | "item" | "busy" | "waiting"

/** The phase of a watch that is on; undefined for one that is not. */
function phaseOf(view: WatchView): WatchPhase | undefined {
  if (view.kind !== "on") {
    return undefined
  }
  if (view.stopping) {
    return "stopping"
  }
  if (view.item !== undefined) {
    return "item"
  }
  if (view.busy) {
    return "busy"
  }
  return "waiting"
}

/** The stop of the watch that runs, or of the one item's run it holds. */
function unwatchAction(item: string | undefined): NowAction {
  if (item !== undefined) {
    return {
      kind: "unwatch",
      label: "stop",
      primary: false,
      question: `Stop the implementation of ${itemLabel(item)}? The run it started is stopped; landed work is preserved.`,
    }
  }
  return {
    kind: "unwatch",
    label: "stop the watch",
    primary: false,
    question:
      "Stop the watch? It takes no further work, and a run it started is stopped; landed work is preserved.",
  }
}

/** What a watch that is on is, at the front of its line. */
function watchTitle(view: WatchView & { kind: "on" }, selection: string): string {
  let target = selection
  let running = `Watching ${target}`
  if (view.item !== undefined) {
    target = itemLabel(view.item)
    running = `Implementing ${target}`
  }
  if (!view.stopping) {
    return running
  }
  if (view.item !== undefined) {
    return `Stopping the run of ${target}`
  }
  return "Stopping the watch"
}

/** The line of a watch that is on: what it is, its step, how long the step has run and when it looks next. */
function onText(view: WatchView & { kind: "on" }, selection: string, now: number): string {
  let next: string | undefined
  if (view.nextLookAt !== undefined && !view.stopping) {
    next = `next look in ${ageOfMs(Math.max(0, view.nextLookAt - now))}`
  }
  let current: string | undefined
  if (view.now !== undefined) {
    current = oneLine(view.now, NOW_NOTE_CHARACTERS)
  }
  let age: string | undefined
  if (view.nowSince !== undefined && now - view.nowSince >= AGED_STEP_MS) {
    age = `for ${ageOfMs(now - view.nowSince)}`
  }
  return dotted([watchTitle(view, selection), current, age, next])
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
    default:
      return {
        kind: "on",
        text: onText(view, selection, now),
        ...(view.last !== undefined && {
          last: `Last: ${oneLine(view.last, NOW_NOTE_CHARACTERS)}`,
        }),
        ...(!view.stopping && { actions: [unwatchAction(view.item)] }),
      }
  }
}

export { phaseOf, unwatchAction, watchOf }
