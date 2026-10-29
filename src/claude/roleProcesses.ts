/**
 * Role processes of one Claude Code engine: the cap on live roles, the restart budget, the record of
 * every process a role has launched, and the drain of the supervisor. Reaping of role process groups
 * an earlier engine left behind lives in roleProcessRegistry.ts.
 */

import { appendDiagnostic } from "../diagnostics.ts"
import { failAfterCleanup, settleAll } from "../dispose.ts"
import { asRefusal, errorMessage } from "../errorMessage.ts"
import { noop } from "../noop.ts"
import type { CreateRoleProcess, RoleProcess, RoleSpec } from "./roleContract.ts"

/** Owner named in the aggregated failure of a role's cleanup. */
const ROLE_CLEANUP_LABEL = "claude roles"

/**
 * Named cap on live role processes. It equals the host's default concurrent subagent ceiling, so a
 * role the engine admits always has a host slot; config validation keeps `concurrency` under it.
 */
const MAX_CONCURRENT_ROLE_PROCESSES = 20

/** Restarts a role may spend, each with the same spec (the driver resumes), after an unexpected exit. */
const MAX_ROLE_RESTARTS = 3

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
   * a failed start closes its process and frees its slot. Resolves once the role's process has started.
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
  /** Roles held, including ones still starting. */
  readonly size: () => number
  /** Refuses every later start, then closes every role and waits for each close. */
  readonly drain: () => Promise<void>
}

/** One spawned process of a role and the settlement of its start. */
interface Launch {
  readonly handle: RoleProcess
  readonly started: Promise<void>
}

/** One role the supervisor holds: its spec, the launch serving it and its restart and drain state. */
interface LiveRole {
  readonly spec: RoleSpec
  launch: Launch
  restarts: number
  draining: boolean
}

/** Every launch of each role, keyed by session id, until the role is forgotten. */
type LaunchRecords = Map<string, RoleProcess[]>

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

/** Refuses a start whose session is already live or whose cap is full, before anything spawns. */
function admitRole(live: ReadonlyMap<string, LiveRole>, sessionId: string): void {
  if (live.has(sessionId)) {
    throw new Error(asRefusal(`role ${sessionId} is already running`))
  }
  if (live.size >= MAX_CONCURRENT_ROLE_PROCESSES) {
    throw new Error(
      asRefusal(
        `${MAX_CONCURRENT_ROLE_PROCESSES} role processes are already running; wait for one to finish`,
      ),
    )
  }
}

/**
 * Follows one role's process: an exit outside a drain or an end restarts it within the restart budget,
 * and any other exit ends the role. A restart that fails to start closes its process and ends the role.
 */
async function superviseRole(
  role: LiveRole,
  live: Map<string, LiveRole>,
  records: LaunchRecords,
  options: RoleSupervisorOptions,
): Promise<void> {
  const { sessionId } = role.spec
  await role.launch.handle.exited
  if (role.draining || live.get(sessionId) !== role) {
    return
  }
  if (role.restarts >= MAX_ROLE_RESTARTS) {
    live.delete(sessionId)
    return
  }
  role.restarts += 1
  // A restart has no caller to cancel it: the start's own initialize timeout bounds it, and drain closes it.
  const restart = launchRole(options, records, role.spec, new AbortController().signal)
  role.launch = restart
  try {
    await restart.started
  } catch (error) {
    live.delete(sessionId)
    return failAfterCleanup(
      error,
      [() => restart.handle.close(options.graceMs)],
      ROLE_CLEANUP_LABEL,
    )
  }
  return superviseRole(role, live, records, options)
}

/** Closes every live role at once, marking each so no exit restarts it, and removes the ones that closed. */
async function drainLive(
  live: Map<string, LiveRole>,
  options: RoleSupervisorOptions,
): Promise<void> {
  const roles = [...live.values()]
  for (const role of roles) {
    role.draining = true
  }
  try {
    await settleAll(
      roles.map(async (role) => {
        await role.launch.started.catch(noop)
        await role.launch.handle.close(options.graceMs)
      }),
      (failed) => `${failed} role process(es) failed to close`,
    )
  } finally {
    for (const role of roles) {
      if (live.get(role.spec.sessionId) === role) {
        live.delete(role.spec.sessionId)
      }
    }
  }
}

/** Creates the supervisor of one engine's roles over a process driver. */
function createRoleSupervisor(options: RoleSupervisorOptions): RoleSupervisor {
  const live = new Map<string, LiveRole>()
  const records: LaunchRecords = new Map()
  // Set by drain before its snapshot, so every admitted role is in the snapshot and none is admitted after it.
  let draining = false
  return {
    start: async (spec, signal) => {
      if (draining) {
        throw new Error(asRefusal("the role supervisor is draining; no role may start"))
      }
      admitRole(live, spec.sessionId)
      const role: LiveRole = {
        spec,
        launch: launchRole(options, records, spec, signal),
        restarts: 0,
        draining: false,
      }
      live.set(spec.sessionId, role)
      try {
        await role.launch.started
      } catch (error) {
        live.delete(spec.sessionId)
        return failAfterCleanup(
          error,
          [() => role.launch.handle.close(options.graceMs)],
          ROLE_CLEANUP_LABEL,
        )
      }
      if (role.draining) {
        throw new Error(asRefusal(`role ${spec.sessionId} was drained while it started`))
      }
      superviseRole(role, live, records, options).catch((error: unknown) => {
        appendDiagnostic(`role ${spec.sessionId} supervision failed: ${errorMessage(error)}`)
      })
    },
    process: (sessionId) => live.get(sessionId)?.launch.handle,
    handles: (sessionId) => records.get(sessionId) ?? [],
    end: async (sessionId) => {
      const role = live.get(sessionId)
      if (role === undefined) {
        return
      }
      role.draining = true
      live.delete(sessionId)
      await role.launch.started.catch(noop)
      await role.launch.handle.close(options.graceMs)
    },
    forget: (sessionId) => {
      if (!live.has(sessionId)) {
        records.delete(sessionId)
      }
    },
    size: () => live.size,
    drain: () => {
      draining = true
      return drainLive(live, options)
    },
  }
}

export type { RoleSupervisor }
export { createRoleSupervisor, MAX_CONCURRENT_ROLE_PROCESSES, MAX_ROLE_RESTARTS }
