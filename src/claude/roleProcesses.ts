/**
 * Role processes of one Claude Code engine: the cap on tracked roles, the restart budget, the record of
 * every process a role has launched, and the drain of the supervisor. Reaping of role process groups
 * an earlier engine left behind lives in roleProcessRegistry.ts.
 */

import { appendDiagnostic } from "../diagnostics.ts"
import { failAfterCleanup, settleAll } from "../dispose.ts"
import { asRefusal, errorMessage } from "../errorMessage.ts"
import { noop } from "../noop.ts"
import {
  type CreateRoleProcess,
  ROLE_CLEANUP_LABEL,
  type RoleProcess,
  type RoleSpec,
} from "./roleContract.ts"
import { GroupUngroupableError } from "./roleProcessStream.ts"

/**
 * Named cap on tracked role processes, closing ones included. It equals the host's default concurrent
 * subagent ceiling, so a role the engine admits always has a host slot; config validation keeps
 * `concurrency` under it.
 */
const MAX_CONCURRENT_ROLE_PROCESSES = 20

/** Restarts a role may spend, each with the same spec (the driver resumes), after an unexpected exit. */
const MAX_ROLE_RESTARTS = 3

/** The executable each role process starts, resolved on the engine's PATH. */
const ROLE_EXECUTABLE = "claude"

/** The process driver the supervisor starts roles with, the executable it spawns and the drain grace. */
interface RoleSupervisorOptions {
  readonly createProcess: CreateRoleProcess
  readonly executable: string
  readonly graceMs: number
}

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
  /** The role's live process, replaced on a restart; undefined while the role is closing or not tracked. */
  readonly process: (sessionId: string) => RoleProcess | undefined
  /** Settles once the role's current launch has started or failed to start; resolves at once when the role is not tracked. */
  readonly startSettled: (sessionId: string) => Promise<void>
  /** Every process the role has launched since it was forgotten, oldest first. */
  readonly handles: (sessionId: string) => readonly RoleProcess[]
  /** Ends a tracked role without a restart: its process is closed within the grace, then killed. */
  readonly end: (sessionId: string) => Promise<void>
  /** Drops a role's launch record once the role is over; a tracked role is never forgotten. */
  readonly forget: (sessionId: string) => void
  /** Refuses every later start, then closes every tracked role and waits for each close. */
  readonly drain: () => Promise<void>
}

/** One spawned process of a role and the settlement of its start. */
interface Launch {
  readonly handle: RoleProcess
  readonly started: Promise<void>
}

/**
 * Where one tracked role stands. A role stays in the supervisor's map in every state except after a
 * close has settled, so each end, drain and start reads this one record.
 */
type RoleState =
  /** Its process runs (or is starting); an exit outside a drain or an end restarts it. */
  | "running"
  /** A close is in flight; no exit restarts the role, and a start still pending is cancelled. */
  | "closing"
  /** Its last close rejected while its process may still run; an end or drain closes it again. */
  | "close-failed"
  /** Its process exited but its group could not be signalled, so it can neither restart nor start. */
  | "exited-ungroupable"
  /** Its process exited but its pid record could not be removed, so it can neither restart nor start. */
  | "exit-unrecorded"

/** The states a rejected launch exit leaves a role in; each forbids a restart or a start. */
type ExitState = Extract<RoleState, "exited-ungroupable" | "exit-unrecorded">

/** One role the supervisor holds: its spec, the launch serving it and its restart and close state. */
interface LiveRole {
  readonly spec: RoleSpec
  launch: Launch
  restarts: number
  state: RoleState
  /** The close in flight while `state` is "closing"; every end or drain meeting it awaits this promise. */
  close: Promise<void> | undefined
  /** The state a launch's rejected exit left; a close that then fails leaves the role in it. */
  exitState: ExitState | undefined
  /** Aborted when a close begins, cancelling a start or restart that is still pending. */
  readonly cancel: AbortController
}

/** Every launch of each role, keyed by session id, until the role is forgotten. */
type LaunchRecords = Map<string, RoleProcess[]>

/** The supervisor's shared state, passed whole to the role follower and the failed-start path. */
interface SupervisorState {
  readonly live: Map<string, LiveRole>
  readonly records: LaunchRecords
  readonly options: RoleSupervisorOptions
}

/**
 * Closes one tracked role's process once its start has settled, so the close never races its spawn. The
 * start is cancelled first, so a restart stuck in its initialize handshake cannot hold the close.
 */
async function closeRoleProcess(role: LiveRole, graceMs: number): Promise<void> {
  role.cancel.abort()
  await role.launch.started.catch(noop)
  await role.launch.handle.close(graceMs)
}

/**
 * Begins closing a tracked role, or joins the close already in flight. The role leaves the map only when
 * its close succeeds; a failed close sets its state from what the exit recorded, so the role stays tracked.
 */
function requestClose(state: SupervisorState, role: LiveRole): Promise<void> {
  if (role.close !== undefined) {
    return role.close
  }
  const { sessionId } = role.spec
  role.state = "closing"
  const close = closeRoleProcess(role, state.options.graceMs).then(
    () => {
      role.close = undefined
      state.live.delete(sessionId)
    },
    (error: unknown) => {
      role.close = undefined
      role.state = role.exitState ?? "close-failed"
      throw error
    },
  )
  role.close = close
  return close
}

/**
 * Records a launch's exit rejection on its role: its group could not be signalled or its pid record could
 * not be removed, so the role cannot restart or start again. A close in flight decides the state when it
 * settles; a role whose close already failed moves to the same state, so its refusal never tells the
 * operator to end a role that cannot end.
 */
function watchExit(role: LiveRole, launch: Launch): void {
  launch.handle.exited.then(noop, (error: unknown) => {
    role.exitState = exitStateOf(error)
    if (role.state === "running" || role.state === "close-failed") {
      role.state = role.exitState
    }
  })
}

/** The state a rejected exit leaves: an ungroupable group, else a pid record that could not be removed. */
function exitStateOf(error: unknown): ExitState {
  if (error instanceof GroupUngroupableError) {
    return "exited-ungroupable"
  }
  return "exit-unrecorded"
}

/** Spawns a fresh process for one role, records it and starts it. */
function launchRole(
  options: RoleSupervisorOptions,
  records: LaunchRecords,
  spec: RoleSpec,
  signal: AbortSignal,
): Launch {
  const handle = options.createProcess(options.executable)
  const launches = records.get(spec.sessionId) ?? []
  launches.push(handle)
  records.set(spec.sessionId, launches)
  return { handle, started: handle.start(spec, signal) }
}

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

/**
 * Ends a role whose launch failed to start: closes the launch's process group, keeping the role tracked
 * until that close settles. A failed close leaves the role tracked with the state the close recorded.
 */
function failStartedRole(state: SupervisorState, role: LiveRole, error: unknown): Promise<never> {
  return failAfterCleanup(error, [() => requestClose(state, role)], ROLE_CLEANUP_LABEL)
}

/**
 * Follows one role's process: an exit outside a drain or an end restarts it within the restart budget,
 * and any other exit leaves the role. A restart that fails to start closes its process and ends the role.
 * A rejected exit is recorded by watchExit and rejects here, so the role's group is never forgotten.
 */
async function superviseRole(role: LiveRole, state: SupervisorState): Promise<void> {
  const { live, records, options } = state
  const { sessionId } = role.spec
  await role.launch.handle.exited
  if (role.state !== "running" || live.get(sessionId) !== role) {
    return
  }
  if (role.restarts >= MAX_ROLE_RESTARTS) {
    live.delete(sessionId)
    return
  }
  role.restarts += 1
  // A restart has no caller to cancel it; closing the role cancels it instead.
  const restart = launchRole(options, records, role.spec, role.cancel.signal)
  role.launch = restart
  watchExit(role, restart)
  try {
    await restart.started
  } catch (error) {
    // A restart cancelled by a close is closed by that close, which also waits for it. The close promise
    // is set exactly while the role is closing, and a read here sees it after the await.
    if (role.close !== undefined) {
      return
    }
    return failStartedRole(state, role, error)
  }
  return superviseRole(role, state)
}

/**
 * Closes every tracked role at once and waits for every close, including ones an earlier `end` started.
 * Each failed close is reported, so no role process outlives the drain without the drain failing.
 */
async function drainLive(state: SupervisorState): Promise<void> {
  const closes = [...state.live.values()].map((role) => requestClose(state, role))
  await settleAll(closes, (failed) => `${failed} role process(es) failed to close`)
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
      if (role === undefined || role.state === "closing") {
        return
      }
      return role.launch.handle
    },
    startSettled: (sessionId) => settleStart(live, sessionId),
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
export {
  createRoleSupervisor,
  MAX_CONCURRENT_ROLE_PROCESSES,
  MAX_ROLE_RESTARTS,
  ROLE_CAP_MESSAGE,
  ROLE_EXECUTABLE,
}
