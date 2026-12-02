/**
 * Role processes of one Claude Code engine: the supervisor that starts, tracks and closes them, and the
 * record of every process a role has launched. The cap and the start refusals live in
 * roleProcessAdmission.ts, the restart loop in roleProcessSupervise.ts and the close and drain in
 * roleProcessClose.ts. Reaping of role process groups an earlier engine left behind lives in
 * roleProcessRegistry.ts.
 */

import { appendDiagnostic } from "@makina/core/diagnostics.ts"
import { asRefusal, errorMessage } from "@makina/core/errorMessage.ts"
import { noop } from "@makina/core/noop.ts"
import type { RoleProcess, RoleSpec } from "./roleContract.ts"
import { admitRole } from "./roleProcessAdmission.ts"
import { drainLive, failStartedRole, requestClose, watchExit } from "./roleProcessClose.ts"
import { superviseRole } from "./roleProcessSupervise.ts"
import {
  type Launch,
  type LaunchRecords,
  type LiveRole,
  launchRole,
  type RoleSupervisorOptions,
  type SupervisorState,
} from "./roleSupervisorState.ts"

/**
 * Supervises one engine's role processes. A role whose process exits outside a drain or an `end` is
 * restarted with the same spec up to MAX_ROLE_RESTARTS times; every launch stays recorded until the
 * role is forgotten, so a transcript spans its restarts.
 */
interface RoleSupervisor {
  /**
   * Starts one role. A duplicate session id or a full cap refuses before anything is spawned. A start
   * that fails closes its process; if that close fails too, the role stays tracked. An end or drain
   * that meets the start cancels it, and the start then rejects without closing again.
   */
  readonly start: (spec: RoleSpec, signal: AbortSignal) => Promise<void>
  /**
   * The role's live process, replaced on a restart; undefined while the role is closing, after a failed close (its
   * start is then refused until an end settles that close), or not tracked.
   */
  readonly process: (sessionId: string) => RoleProcess | undefined
  /** Settles once the role's current launch has started or failed to start; resolves at once when the role is not tracked. */
  readonly startSettled: (sessionId: string) => Promise<void>
  /**
   * The role's live process once its current launch passed its whole start (a process whose session id is set may
   * still be in its initialize handshake); undefined while it starts, restarts, closes or is not tracked.
   */
  readonly startedProcess: (sessionId: string) => RoleProcess | undefined
  /** Every process the role has launched since it was forgotten, oldest first. */
  readonly handles: (sessionId: string) => readonly RoleProcess[]
  /** Ends a tracked role without a restart: its process is closed within the grace, then killed. */
  readonly end: (sessionId: string) => Promise<void>
  /** Drops a role's launch record once the role is over; a tracked role is never forgotten. */
  readonly forget: (sessionId: string) => void
  /** Refuses every later start, then closes every tracked role and waits for each close. */
  readonly drain: () => Promise<void>
}

/** A newly started role, tracked in the running state with its launch and cancel controller. */
function newLiveRole(spec: RoleSpec, launch: Launch, cancel: AbortController): LiveRole {
  return {
    spec,
    launch,
    restarts: 0,
    state: "running",
    close: undefined,
    exitState: undefined,
    cancel,
  }
}

/** Settles once a tracked role's current launch has started or failed to start; resolves at once when untracked. */
function settleStart(live: ReadonlyMap<string, LiveRole>, sessionId: string): Promise<void> {
  return live.get(sessionId)?.launch.started.catch(noop) ?? Promise.resolve()
}

/** Creates the supervisor of one engine's roles over a process driver. */
function createRoleSupervisor(options: RoleSupervisorOptions): RoleSupervisor {
  const live = new Map<string, LiveRole>()
  const records: LaunchRecords = new Map()
  const state: SupervisorState = { live, records, options }
  // Set by drain before its snapshot, so every admitted role is in the snapshot and none is admitted after it.
  let draining = false
  return {
    start: async (spec, signal) => {
      if (draining) {
        throw new Error(asRefusal("the role supervisor is draining; no role may start"))
      }
      admitRole(live, spec.sessionId)
      const cancel = new AbortController()
      const launch = launchRole(options, records, spec, AbortSignal.any([signal, cancel.signal]))
      const role = newLiveRole(spec, launch, cancel)
      watchExit(role, launch)
      live.set(spec.sessionId, role)
      try {
        await launch.started
      } catch (error) {
        // The close that cancelled this start closes its process and waits for it, so the start only reports.
        if (role.state === "closing") {
          throw new Error(asRefusal(`role ${spec.sessionId} was closed while it started`), {
            cause: error,
          })
        }
        return failStartedRole(state, role, error)
      }
      if (role.state === "closing") {
        throw new Error(asRefusal(`role ${spec.sessionId} was closed while it started`))
      }
      superviseRole(role, state).catch((error: unknown) => {
        appendDiagnostic(`role ${spec.sessionId} supervision failed: ${errorMessage(error)}`)
      })
    },
    process: (sessionId) => {
      const role = live.get(sessionId)
      if (role === undefined || role.state === "closing" || role.state === "close-failed") {
        return
      }
      return role.launch.handle
    },
    startSettled: (sessionId) => settleStart(live, sessionId),
    startedProcess: (sessionId) => {
      const role = live.get(sessionId)
      if (role === undefined || role.state !== "running" || !role.launch.hasStarted) {
        return
      }
      return role.launch.handle
    },
    handles: (sessionId) => records.get(sessionId) ?? [],
    end: (sessionId) => {
      const role = live.get(sessionId)
      if (role === undefined) {
        return Promise.resolve()
      }
      return requestClose(state, role)
    },
    forget: (sessionId) => {
      if (!live.has(sessionId)) {
        records.delete(sessionId)
      }
    },
    drain: () => {
      draining = true
      return drainLive(state)
    },
  }
}

export type { RoleSupervisor }
export { createRoleSupervisor }
