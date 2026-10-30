/**
 * Role processes of one Claude Code engine: the cap on live roles, the restart budget, the record of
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

/**
 * Named cap on live role processes. It equals the host's default concurrent subagent ceiling, so a
 * role the engine admits always has a host slot; config validation keeps `concurrency` under it.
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
   * Starts one role. A duplicate live session id or a full cap refuses before anything is spawned, and
   * a failed start closes its process and frees its slot. Resolves once the role's process has started;
   * an end or drain that meets the start cancels it, and the start then rejects without closing again.
   */
  readonly start: (spec: RoleSpec, signal: AbortSignal) => Promise<void>
  /** The role's live process, replaced on a restart; undefined once the role is not live. */
  readonly process: (sessionId: string) => RoleProcess | undefined
  /** Every process the role has launched since it was forgotten, oldest first. */
  readonly handles: (sessionId: string) => readonly RoleProcess[]
  /** Ends a live role without a restart: its process is closed within the grace, then killed. */
  readonly end: (sessionId: string) => Promise<void>
  /** Drops a role's launch record once the role is over; a live role is never forgotten. */
  readonly forget: (sessionId: string) => void
  /** Refuses every later start, then closes every role and waits for each close. */
  readonly drain: () => Promise<void>
}

/** One spawned process of a role and the settlement of its start. */
interface Launch {
  readonly handle: RoleProcess
  readonly started: Promise<void>
}

/**
 * One role the supervisor holds: its spec, the launch serving it and its restart and drain state. The
 * `closing` signal is aborted when the role is closed, cancelling a restart that is still starting.
 */
interface LiveRole {
  readonly spec: RoleSpec
  launch: Launch
  restarts: number
  draining: boolean
  /** Set when the role's exit rejected: its process has ended, but its group could not be signalled. */
  exitFailed: boolean
  readonly closing: AbortController
}

/** Every launch of each role, keyed by session id, until the role is forgotten. */
type LaunchRecords = Map<string, RoleProcess[]>

/**
 * A role close in flight. `settled` is the close itself, so every waiter that did not start it (an end
 * or drain meeting it) also receives a failed close, since the role is then live again.
 */
interface RoleClose {
  readonly sessionId: string
  readonly settled: Promise<void>
}

/** Every role close still in flight, from an `end` or a drain, until its process has been closed. */
type RoleCloses = Set<RoleClose>

/** The supervisor's shared state, passed whole to the role follower and the failed-start path. */
interface SupervisorState {
  readonly live: Map<string, LiveRole>
  readonly closes: RoleCloses
  readonly records: LaunchRecords
  readonly options: RoleSupervisorOptions
}

/**
 * Closes one live role's process once its start has settled, so the close never races its spawn. The
 * start is cancelled first, so a restart stuck in its initialize handshake cannot hold the close.
 */
async function closeRoleProcess(role: LiveRole, graceMs: number): Promise<void> {
  role.closing.abort()
  await role.launch.started.catch(noop)
  await role.launch.handle.close(graceMs)
}

/** Registers a close in flight until it settles, and returns the close for its starter to await. */
function beginClose(closes: RoleCloses, sessionId: string, close: Promise<void>): Promise<void> {
  const entry: RoleClose = { sessionId, settled: close }
  closes.add(entry)
  // Both outcomes unregister the close; the handler also marks a waiter-less rejection as handled.
  const unregister = (): void => {
    closes.delete(entry)
  }
  close.then(unregister, unregister)
  return close
}

/** The settlements of every close in flight for one session id. */
function closesOf(closes: RoleCloses, sessionId: string): Promise<void>[] {
  const settlements: Promise<void>[] = []
  for (const close of closes) {
    if (close.sessionId === sessionId) {
      settlements.push(close.settled)
    }
  }
  return settlements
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

/**
 * Refuses a start whose session is live or still closing, or whose cap is full, before anything spawns.
 * A closing role still holds its process until its close settles, so it counts against the cap.
 */
function admitRole(
  live: ReadonlyMap<string, LiveRole>,
  closes: RoleCloses,
  sessionId: string,
): void {
  if (live.get(sessionId)?.exitFailed === true) {
    throw new Error(
      asRefusal(
        `role ${sessionId} exited, but its process group could not be signalled; end it before starting it again`,
      ),
    )
  }
  if (live.has(sessionId)) {
    throw new Error(asRefusal(`role ${sessionId} is already running`))
  }
  if (closesOf(closes, sessionId).length > 0) {
    throw new Error(asRefusal(`role ${sessionId} is still closing; wait for it to finish`))
  }
  if (live.size + closes.size >= MAX_CONCURRENT_ROLE_PROCESSES) {
    throw new Error(
      asRefusal(
        `${MAX_CONCURRENT_ROLE_PROCESSES} role processes are already running; wait for one to finish`,
      ),
    )
  }
}

/**
 * Ends a role whose launch failed to start: forgets it, then closes the launch's process group. The
 * close is registered, so it counts against the cap and an `end` or drain waits for it.
 */
function failStartedRole(state: SupervisorState, role: LiveRole, error: unknown): Promise<never> {
  const { sessionId } = role.spec
  state.live.delete(sessionId)
  const close = beginClose(state.closes, sessionId, role.launch.handle.close(state.options.graceMs))
  return failAfterCleanup(error, [() => close], ROLE_CLEANUP_LABEL)
}

/**
 * Follows one role's process: an exit outside a drain or an end restarts it within the restart budget,
 * and any other exit ends the role. A restart that fails to start closes its process and ends the role.
 * A rejected exit leaves the role live, since its group may still hold a child: a later end or drain closes it.
 */
async function superviseRole(role: LiveRole, state: SupervisorState): Promise<void> {
  const { live, records, options } = state
  const { sessionId } = role.spec
  try {
    await role.launch.handle.exited
  } catch (error) {
    role.exitFailed = true
    throw error
  }
  if (role.draining || live.get(sessionId) !== role) {
    return
  }
  if (role.restarts >= MAX_ROLE_RESTARTS) {
    live.delete(sessionId)
    return
  }
  role.restarts += 1
  // A restart has no caller to cancel it; closing the role cancels it instead.
  const restart = launchRole(options, records, role.spec, role.closing.signal)
  role.launch = restart
  try {
    await restart.started
  } catch (error) {
    // A restart cancelled by a drain or end is closed by that close, which also waits for it.
    if (role.draining) {
      return
    }
    return failStartedRole(state, role, error)
  }
  return superviseRole(role, state)
}

/**
 * Closes every live role at once, marking each so no exit restarts it and taking each out of the live
 * map first, so a concurrent `end` cannot close it twice. It then waits for every close in flight,
 * including ones an earlier `end` started, and reports each failed close, so no role process outlives
 * the drain without the drain failing.
 */
async function drainLive(state: SupervisorState): Promise<void> {
  const roles = [...state.live.values()]
  for (const role of roles) {
    role.draining = true
    state.live.delete(role.spec.sessionId)
  }
  for (const role of roles) {
    closeLiveRole(state, role)
  }
  await settleAll(
    [...state.closes].map((close) => close.settled),
    (failed) => `${failed} role process(es) failed to close`,
  )
}

/**
 * Closes one role already taken out of the live map. A close that fails puts the role back: its process
 * still runs, so a later end or drain closes it again and waits for that close.
 */
function closeLiveRole(state: SupervisorState, role: LiveRole): Promise<void> {
  const { live, closes, options } = state
  const { sessionId } = role.spec
  const close = closeRoleProcess(role, options.graceMs).catch((error: unknown) => {
    live.set(sessionId, role)
    throw error
  })
  return beginClose(closes, sessionId, close)
}

/** Ends one live role without a restart; a failed close leaves the role live (see closeLiveRole). */
function endLiveRole(state: SupervisorState, role: LiveRole): Promise<void> {
  role.draining = true
  state.live.delete(role.spec.sessionId)
  return closeLiveRole(state, role)
}

/** Creates the supervisor of one engine's roles over a process driver. */
function createRoleSupervisor(options: RoleSupervisorOptions): RoleSupervisor {
  const live = new Map<string, LiveRole>()
  const closes: RoleCloses = new Set()
  const records: LaunchRecords = new Map()
  const state: SupervisorState = { live, closes, records, options }
  // Set by drain before its snapshot, so every admitted role is in the snapshot and none is admitted after it.
  let draining = false
  return {
    start: async (spec, signal) => {
      if (draining) {
        throw new Error(asRefusal("the role supervisor is draining; no role may start"))
      }
      admitRole(live, closes, spec.sessionId)
      const closing = new AbortController()
      const role: LiveRole = {
        spec,
        // A close cancels the initial start too, so a start stuck in its handshake cannot hold the close.
        launch: launchRole(options, records, spec, AbortSignal.any([signal, closing.signal])),
        restarts: 0,
        draining: false,
        exitFailed: false,
        closing,
      }
      live.set(spec.sessionId, role)
      try {
        await role.launch.started
      } catch (error) {
        // The close that cancelled this start closes its process and waits for it, so the start only reports.
        if (role.draining) {
          throw new Error(asRefusal(`role ${spec.sessionId} was closed while it started`), {
            cause: error,
          })
        }
        return failStartedRole(state, role, error)
      }
      if (role.draining) {
        throw new Error(asRefusal(`role ${spec.sessionId} was drained while it started`))
      }
      superviseRole(role, state).catch((error: unknown) => {
        appendDiagnostic(`role ${spec.sessionId} supervision failed: ${errorMessage(error)}`)
      })
    },
    process: (sessionId) => live.get(sessionId)?.launch.handle,
    handles: (sessionId) => records.get(sessionId) ?? [],
    end: (sessionId) => {
      const role = live.get(sessionId)
      if (role === undefined) {
        // Already ending or drained: wait for that close rather than returning while the process lives.
        return Promise.all(closesOf(closes, sessionId)).then(noop)
      }
      return endLiveRole(state, role)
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
export { createRoleSupervisor, MAX_CONCURRENT_ROLE_PROCESSES, MAX_ROLE_RESTARTS, ROLE_EXECUTABLE }
