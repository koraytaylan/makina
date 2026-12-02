/**
 * Closing one engine's role processes: the close of a tracked role, the drain of every role, the cleanup of
 * a start that failed, and the record a rejected launch exit leaves on its role.
 */

import { failAfterCleanup, settleAll } from "@makina/core/dispose.ts"
import { noop } from "@makina/core/noop.ts"
import { ROLE_CLEANUP_LABEL } from "./roleContract.ts"
import { GroupUngroupableError } from "./roleProcessExit.ts"
import type { ExitState, Launch, LiveRole, SupervisorState } from "./roleSupervisorState.ts"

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
 * Closes every tracked role at once and waits for every close, including ones an earlier `end` started.
 * Each failed close is reported, so no role process outlives the drain without the drain failing.
 */
async function drainLive(state: SupervisorState): Promise<void> {
  const closes = [...state.live.values()].map((role) => requestClose(state, role))
  await settleAll(closes, (failed) => `${failed} role process(es) failed to close`)
}

/**
 * Ends a role whose launch failed to start: closes the launch's process group, keeping the role tracked
 * until that close settles. A failed close leaves the role tracked with the state the close recorded.
 */
function failStartedRole(state: SupervisorState, role: LiveRole, error: unknown): Promise<never> {
  return failAfterCleanup(error, [() => requestClose(state, role)], ROLE_CLEANUP_LABEL)
}

/** The state a rejected exit leaves: an ungroupable group, else a pid record that could not be removed. */
function exitStateOf(error: unknown): ExitState {
  if (error instanceof GroupUngroupableError) {
    return "exited-ungroupable"
  }
  return "exit-unrecorded"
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

export { drainLive, failStartedRole, requestClose, watchExit }
