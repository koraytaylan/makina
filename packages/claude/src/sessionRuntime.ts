/**
 * The role runtime the session API drives, bound once per engine, and the driver of roles as processes. A role takes
 * the bound driver when it is created; the process driver stands for a runtime with none, and goes with the process
 * layer.
 */

import { reloadSafeRegistry } from "@makina/core/hostRegistry.ts"
import type { MainSessionFacts } from "./roleContract.ts"
import { refusal } from "./sessionErrors.ts"
import { closeRole, removeStateDirectory } from "./sessionRoleProcess.ts"
import {
  clearRoleEnvironment,
  interruptRoleTurn,
  promptRole,
  removeSession,
  waitRole,
} from "./sessionRoles.ts"
import type {
  ClaudeRoleRuntime,
  ProcessRoleRuntime,
  RoleDriver,
  RoleSession,
} from "./sessionState.ts"
import { roleTranscript } from "./sessionTranscript.ts"

interface RoleRuntimeRegistry {
  runtime: ClaudeRoleRuntime | undefined
}

function runtimeRegistry(): RoleRuntimeRegistry {
  return reloadSafeRegistry<RoleRuntimeRegistry>("claude-role-runtime", () => ({
    runtime: undefined,
  }))
}

/**
 * Binds the role runtime the session methods drive. The returned function unbinds it, but only while
 * it is still the bound runtime, so an unload never unbinds a successor.
 */
function bindClaudeRoleRuntime(runtime: ClaudeRoleRuntime): () => void {
  const registry = runtimeRegistry()
  registry.runtime = runtime
  return () => {
    if (registry.runtime === runtime) {
      registry.runtime = undefined
    }
  }
}

function boundRuntime(): ClaudeRoleRuntime {
  const { runtime } = runtimeRegistry()
  if (runtime === undefined) {
    throw refusal("the Claude Code role runtime is not running, so role sessions cannot be driven")
  }
  return runtime
}

/** The bound driver of roles as agents, when that is how this engine runs them. */
function boundAgentDriver(): RoleDriver | undefined {
  return runtimeRegistry().runtime?.agents
}

/** The main session's facts as the bound runtime last heard them. */
function mainFacts(): MainSessionFacts | undefined {
  return runtimeRegistry().runtime?.mainFacts()
}

/** The bound runtime of roles as processes. */
function boundProcessRuntime(): ProcessRoleRuntime {
  const runtime = boundRuntime()
  if (runtime.agents !== undefined) {
    throw refusal("this role runs as a process, but the bound role runtime runs agents")
  }
  return runtime
}

/** Closes a role at unload and removes its state directory once the close succeeded, as a removal does. */
async function closeAndRemoveRole(role: RoleSession): Promise<void> {
  await closeRole(role)
  await removeStateDirectory(role, true)
}

/** Roles as one `claude -p` process each. */
const PROCESS_DRIVER: RoleDriver = {
  prompt: (role, input, signal) => promptRole(boundProcessRuntime(), role, input, signal),
  wait: waitRole,
  transcript: roleTranscript,
  interrupt: interruptRoleTurn,
  clearEnvironment: clearRoleEnvironment,
  remove: removeSession,
  unload: closeAndRemoveRole,
  activity: (role) => role.roles?.process(role.sessionId)?.lastActivityAt?.(),
}

export { bindClaudeRoleRuntime, boundAgentDriver, boundRuntime, mainFacts, PROCESS_DRIVER }
