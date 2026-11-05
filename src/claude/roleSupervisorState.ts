/**
 * Shared state of one engine's role supervisor: the tracked role and launch records every supervisor
 * module reads and changes, and the launch of one spawned process.
 */

import type { CreateRoleProcess, RoleProcess, RoleSpec } from "./roleContract.ts"

/** The process driver the supervisor starts roles with, the executable it spawns and the drain grace. */
interface RoleSupervisorOptions {
  readonly createProcess: CreateRoleProcess
  readonly executable: string
  readonly graceMs: number
}

/** One spawned process of a role and the settlement of its start. */
interface Launch {
  readonly handle: RoleProcess
  readonly started: Promise<void>
  /** Set once `started` resolved: the process passed its whole start, handshake included. */
  hasStarted: boolean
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

/** The supervisor's shared state, passed whole to every supervisor module. */
interface SupervisorState {
  readonly live: Map<string, LiveRole>
  readonly records: LaunchRecords
  readonly options: RoleSupervisorOptions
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
  const launch: Launch = { handle, started: handle.start(spec, signal), hasStarted: false }
  launch.started.then(
    () => {
      launch.hasStarted = true
    },
    () => undefined,
  )
  return launch
}

export type {
  ExitState,
  Launch,
  LaunchRecords,
  LiveRole,
  RoleState,
  RoleSupervisorOptions,
  SupervisorState,
}
export { launchRole }
