/**
 * The engine's ring of recent run events: the role milestones and notices the main session was sent,
 * newest last, for the dashboard pane's events list. It is process-wide state, so a reloaded module
 * keeps the events its predecessor recorded.
 */

import { excerpt } from "../excerpt.ts"
import { reloadSafeRegistry } from "../hostRegistry.ts"

/** How many run events the ring keeps; an older event is dropped as a newer one arrives. */
const MAX_RUN_EVENTS = 6
/** Longest run event the ring keeps, in characters; a longer one is excerpted. */
const MAX_RUN_EVENT_CHARACTERS = 500
/** The registry name the ring lives under. */
const RUN_EVENTS_REGISTRY_NAME = "claude-run-events"

interface RunEventRing {
  readonly events: string[]
}

function runEventRing(): RunEventRing {
  return reloadSafeRegistry<RunEventRing>(RUN_EVENTS_REGISTRY_NAME, () => ({ events: [] }))
}

/** Records one run event, excerpted to its bound, dropping the oldest once the ring holds MAX_RUN_EVENTS. */
function recordRunEvent(text: string): void {
  const { events } = runEventRing()
  events.push(excerpt(text, MAX_RUN_EVENT_CHARACTERS))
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
  recentRunEvents,
  recordRunEvent,
}
