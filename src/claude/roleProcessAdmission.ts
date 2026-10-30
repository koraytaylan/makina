/**
 * Admission of one engine's role starts: the cap on tracked roles and the refusal of a session that is
 * still tracked. Both refusals throw before anything is spawned.
 */

import { asRefusal } from "../errorMessage.ts"
import type { LiveRole, RoleState } from "./roleSupervisorState.ts"

/**
 * Named cap on tracked role processes, closing ones included. It equals the host's default concurrent
 * subagent ceiling, so a role the engine admits always has a host slot; config validation keeps
 * `concurrency` under it.
 */
const MAX_CONCURRENT_ROLE_PROCESSES = 20

/** The message of a start refused because every role process slot is taken. */
const ROLE_CAP_MESSAGE = `${MAX_CONCURRENT_ROLE_PROCESSES} role processes are already running; wait for one to finish`

/** The refusal for a start whose session is still tracked, named by the state that tracks it. */
const TRACKED_ROLE_REFUSALS: Record<RoleState, (sessionId: string) => string> = {
  running: (sessionId) => `role ${sessionId} is already running`,
  closing: (sessionId) => `role ${sessionId} is still closing; wait for it to finish`,
  "close-failed": (sessionId) =>
    `role ${sessionId} failed to close; end it before starting it again`,
  "exited-ungroupable": (sessionId) =>
    `role ${sessionId} exited, but its process group could not be signalled; it stays tracked and cannot start again`,
  "exit-unrecorded": (sessionId) =>
    `role ${sessionId} exited, but its pid record could not be removed; it stays tracked and cannot start again`,
}

/**
 * Refuses a start whose session is tracked, or whose cap is full, before anything spawns. Every tracked
 * role counts against the cap, closing and close-failed ones included, since each may still hold a process.
 */
function admitRole(live: ReadonlyMap<string, LiveRole>, sessionId: string): void {
  const tracked = live.get(sessionId)
  if (tracked !== undefined) {
    throw new Error(asRefusal(TRACKED_ROLE_REFUSALS[tracked.state](sessionId)))
  }
  if (live.size >= MAX_CONCURRENT_ROLE_PROCESSES) {
    throw new Error(asRefusal(ROLE_CAP_MESSAGE))
  }
}

export { admitRole, MAX_CONCURRENT_ROLE_PROCESSES, ROLE_CAP_MESSAGE }
