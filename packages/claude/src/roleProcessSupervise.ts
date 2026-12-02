/**
 * Supervision loop of one engine's role processes: the restart of a role whose process exits unexpectedly,
 * within the restart budget, and the end of a role that is restarted too often or closed.
 */

import { failStartedRole, watchExit } from "./roleProcessClose.ts"
import { type LiveRole, launchRole, type SupervisorState } from "./roleSupervisorState.ts"
import { recordRunEvent } from "./runEvents.ts"

/** Restarts a role may spend, each with the same spec (the driver resumes), after an unexpected exit. */
const MAX_ROLE_RESTARTS = 3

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
  recordRunEvent(
    `Restarting role ${sessionId} after its process exited (${role.restarts} of ${MAX_ROLE_RESTARTS}).`,
  )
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

export { MAX_ROLE_RESTARTS, superviseRole }
