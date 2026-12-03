/**
 * How an engine runs its roles: the role agents it starts before anything can adopt a run, the paths no role may
 * reach, and the runtime the session API drives.
 */

import { asRefusal, errorCode } from "@makina/core/errorMessage.ts"
import { canonicalPathSync } from "@makina/core/fsCanonicalPath.ts"
import { noop } from "@makina/core/noop.ts"
import { makinaStateHome } from "@makina/core/stateHome.ts"
import type { BridgeProducer } from "./bridgeQueue.ts"
import type { HostRequestPayload } from "./bridgeRequests.ts"
import type { ClaudeHostParts } from "./contract.ts"
import type { ClaudeServerDeps } from "./lifecycle.ts"
import { createRoleAgents, type RoleAgents } from "./roleAgents.ts"
import type { MainSessionFacts, RoleBridge } from "./roleContract.ts"
import type { RoleCredentials } from "./roleRegistry.ts"
import { roleCeiling } from "./roleRuntimeSetting.ts"
import { bindClaudeRoleRuntime } from "./sessionRuntime.ts"
import { callCoreTool } from "./toolRouter.ts"

/**
 * The canonical form of a path the roles must never reach. A path that cannot be resolved (a symbolic
 * loop, an unreadable ancestor) refuses the start, naming the path, rather than throwing a raw errno.
 */
function resolveProtectedPath(path: string): string {
  try {
    return canonicalPathSync(path)
  } catch (error) {
    throw new Error(
      asRefusal(`protected path ${path} could not be resolved: ${errorCode(error)}`),
      {
        cause: error,
      },
    )
  }
}

/**
 * The canonical paths no role may reach: the role state root, the state home and the engine server's own
 * directory, which holds its socket and credential. That directory lies under the state home wherever the
 * server chose it, and is named all the same, so a server placed elsewhere stays out of a role's reach.
 */
function protectedRoleState(
  roleStateRoot: string,
  endpointDirectory: string | undefined,
): string[] {
  return [
    roleStateRoot,
    // Host-owned records (proofs, attempts, approval, planning) live under the state home.
    makinaStateHome(),
    ...[endpointDirectory].filter((path): path is string => path !== undefined),
  ].map(resolveProtectedPath)
}

/**
 * Binds the role runtime the session API drives, when this engine runs roles. The returned function
 * unbinds it; an engine without roles binds nothing.
 */
function bindRoles(
  deps: ClaudeServerDeps,
  wiring: {
    readonly agents: RoleAgents | undefined
    readonly bridge: RoleBridge | undefined
    readonly mainFacts: () => MainSessionFacts
    readonly parts: ClaudeHostParts
    /** Where the main session's prompts and notices are queued for the mod. */
    readonly queue: BridgeProducer
  },
): () => void {
  const { roles, roleStateRoot, endpointDirectory } = deps
  const { agents, bridge, mainFacts, parts, queue } = wiring
  if (roleStateRoot === undefined) {
    return noop
  }
  const shared = {
    stateRoot: roleStateRoot,
    mainFacts,
    publish: (payload: HostRequestPayload) => {
      const accepted = queue.enqueue(payload)
      if (!accepted.ok) {
        throw new Error(asRefusal(accepted.message))
      }
    },
  }
  if (agents !== undefined) {
    const protectedPaths = protectedRoleState(roleStateRoot, endpointDirectory)
    return bindClaudeRoleRuntime({ ...shared, protectedPaths, agents })
  }
  if (roles === undefined || bridge === undefined) {
    return noop
  }
  return bindClaudeRoleRuntime({
    ...shared,
    protectedPaths: protectedRoleState(roleStateRoot, endpointDirectory),
    roles,
    bridge,
    invokeTool: (sessionId, name, args, signal) =>
      callCoreTool({ tools: parts.tools, sessionId, signal }, name, args),
  })
}

/** The role agents of an engine that runs roles that way, with the state they guard resolved before any of them starts. */
function startRoleAgents(
  deps: ClaudeServerDeps,
  queue: BridgeProducer,
  credentials: RoleCredentials,
): RoleAgents | undefined {
  const { agentRoles, roleStateRoot } = deps
  if (agentRoles === undefined || roleStateRoot === undefined) {
    return undefined
  }
  return createRoleAgents({
    queue,
    credentials,
    stateRoot: roleStateRoot,
    protectedPaths: protectedRoleState(roleStateRoot, deps.endpointDirectory),
    ceiling: roleCeiling(),
    notify: (text) => {
      queue.enqueue({ kind: "notice", text })
    },
    ...agentRoles,
  })
}

export { bindRoles, startRoleAgents }
