/**
 * Role processes of one Claude Code engine: the cap on live roles, the restart budget and the drain
 * of the supervisor. Reaping of role process groups an earlier engine left behind lives in roleProcessRegistry.ts.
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
 * Supervises one engine's role processes. A role whose process exits outside a drain is restarted
 * with the same spec up to MAX_ROLE_RESTARTS times; a drain closes every role and restarts none.
 */
interface RoleSupervisor {
  /**
   * Starts one role. A duplicate session id or a full cap refuses before anything is spawned, and a
   * failed start closes its process and frees its slot. Resolves once the role's process has started.
   */
  readonly start: (spec: RoleSpec, signal: AbortSignal) => Promise<void>
  /** The role's current process, replaced on a restart; undefined once the role has finished. */
  readonly process: (sessionId: string) => RoleProcess | undefined
  /** Roles held, including ones still starting. */
  readonly size: () => number
  /** Closes every role and waits for each close. */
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
  readonly signal: AbortSignal
  launch: Launch
  restarts: number
  draining: boolean
}

/** Spawns a fresh process for one role and starts it. */
function launchRole(options: RoleSupervisorOptions, spec: RoleSpec, signal: AbortSignal): Launch {
  const handle = options.createProcess(options.executable)
  return { handle, started: handle.start(spec, signal) }
}

/** Refuses a start whose session is already held or whose cap is full, before anything spawns. */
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
 * Follows one role's process: an exit outside a drain restarts it within the restart budget, and any
 * other exit ends the role. A restart that fails to start closes its process and ends the role.
 */
async function superviseRole(
  role: LiveRole,
  live: Map<string, LiveRole>,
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
  const restart = launchRole(options, role.spec, role.signal)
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
  return superviseRole(role, live, options)
}

/** Creates the supervisor of one engine's roles over a process driver. */
function createRoleSupervisor(options: RoleSupervisorOptions): RoleSupervisor {
  const live = new Map<string, LiveRole>()
  return {
    start: async (spec, signal) => {
      admitRole(live, spec.sessionId)
      const role: LiveRole = {
        spec,
        signal,
        launch: launchRole(options, spec, signal),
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
      superviseRole(role, live, options).catch((error: unknown) => {
        appendDiagnostic(`role ${spec.sessionId} supervision failed: ${errorMessage(error)}`)
      })
    },
    process: (sessionId) => live.get(sessionId)?.launch.handle,
    size: () => live.size,
    drain: async () => {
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
    },
  }
}

export type { RoleSupervisor }
export { createRoleSupervisor, MAX_CONCURRENT_ROLE_PROCESSES, MAX_ROLE_RESTARTS }
