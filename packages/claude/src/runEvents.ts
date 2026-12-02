/**
 * The engine's ring of recent run events: the role milestones and notices the main session was sent,
 * newest last, for the dashboard pane's events list. It is process-wide state, so a reloaded module
 * keeps the events its predecessor recorded.
 */

import { excerpt } from "@makina/core/excerpt.ts"
import { reloadSafeRegistry } from "@makina/core/hostRegistry.ts"

/** How many run events the ring keeps; an older event is dropped as a newer one arrives. */
const MAX_RUN_EVENTS = 6
/** Longest run event the ring keeps, in characters; a longer one is excerpted. */
const MAX_RUN_EVENT_CHARACTERS = 500
/** The registry name the ring lives under. */
const RUN_EVENTS_REGISTRY_NAME = "claude-run-events"

/** A session id as a role's start notice names it, with its brackets and the space before them. */
const ROLE_SESSION_ID =
  / ?[([]?\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b[)\]]?/gu

/** Events the pane does not list, as {@link readableEvent} says. */
const UNREADABLE_EVENTS: readonly RegExp[] = [
  /^A role finished\.$/u,
  /^Task \S+: [a-z]+\.$/u,
  /^Integration gates \d+\/\d+ — true \(/u,
  /^[{[]/u,
]

interface RunEventRing {
  readonly events: string[]
}

function runEventRing(): RunEventRing {
  return reloadSafeRegistry<RunEventRing>(RUN_EVENTS_REGISTRY_NAME, () => ({ events: [] }))
}

/**
 * An event as a person reads it, or undefined when it tells them nothing: a card already shows a
 * task's stage and a role's end, a gate that is the shell's `true` proves nothing, a role's reply
 * is no event, and a session id means nothing to them.
 */
function readableEvent(text: string): string | undefined {
  const shown = text.replace(ROLE_SESSION_ID, "").trim()
  if (shown === "" || UNREADABLE_EVENTS.some((pattern) => pattern.test(shown))) {
    return undefined
  }
  return shown
}

/**
 * Records one run event a person would read, excerpted to its bound, dropping the oldest once the
 * ring holds MAX_RUN_EVENTS.
 */
function recordRunEvent(text: string): void {
  const shown = readableEvent(text)
  if (shown === undefined) {
    return
  }
  const { events } = runEventRing()
  events.push(excerpt(shown, MAX_RUN_EVENT_CHARACTERS))
  events.splice(0, Math.max(0, events.length - MAX_RUN_EVENTS))
}

/** The recorded run events, oldest first, as a copy the caller may keep. */
function recentRunEvents(): readonly string[] {
  return [...runEventRing().events]
}

export {
  MAX_RUN_EVENT_CHARACTERS,
  MAX_RUN_EVENTS,
  RUN_EVENTS_REGISTRY_NAME,
  readableEvent,
  recentRunEvents,
  recordRunEvent,
}
