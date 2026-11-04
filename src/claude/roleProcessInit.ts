/**
 * Validates the stream init and the initialize reply of one role process against its spec: the session, cwd, permission mode, pinned model, denied tools, pid and the configured MCP servers.
 */

import { isPlainRecord } from "../record.ts"
import { CONTEXT_WINDOW_SUFFIX, type RoleFlags, type RoleSpec } from "./roleContract.ts"
import { type JsonRecord, ROLE_PERMISSION_MODE, type Session } from "./roleSession.ts"
import { failSession } from "./roleSessionRecords.ts"
import type { RoleInitLine } from "./roleStream.ts"

/** Reasons a stream init does not match the role; undefined when it is acceptable. */
function initProblem(init: RoleInitLine, spec: RoleSpec, flags: RoleFlags): string | undefined {
  if (init.sessionId !== spec.sessionId) {
    return "role init reports a different session"
  }
  if (init.cwd !== spec.cwd) {
    return `role init reports cwd ${init.cwd}, not the role checkout`
  }
  if (init.permissionMode !== ROLE_PERMISSION_MODE) {
    return `role init reports permission mode ${init.permissionMode}, not ${ROLE_PERMISSION_MODE}`
  }
  if (!modelMatches(init.model, spec.pin.model)) {
    return `role init reports model ${init.model}, not the pinned ${spec.pin.model}`
  }
  const denied = init.tools.filter((tool) => flags.disallowedTools.includes(tool))
  if (denied.length > 0) {
    return `role init offers denied tools: ${denied.join(", ")}`
  }
  return mcpProblem(init, flags)
}

/**
 * Whether the reported model is the pinned one. A full id must match exactly; an alias pin names its
 * family, so only that family's full id (claude-<alias>-...) matches, never another model.
 */
function modelMatches(reported: string, pinned: string): boolean {
  let alias = pinned
  if (pinned.endsWith(CONTEXT_WINDOW_SUFFIX)) {
    alias = pinned.slice(0, -CONTEXT_WINDOW_SUFFIX.length)
  }
  if (reported === alias) {
    return true
  }
  return !alias.startsWith("claude-") && reported.startsWith(`claude-${alias}-`)
}

/** Every configured MCP server must be listed connected, and nothing unconfigured may be listed. */
function mcpProblem(init: RoleInitLine, flags: RoleFlags): string | undefined {
  const configured = configuredServers(flags)
  for (const server of init.mcpServers) {
    if (!configured.includes(server.name)) {
      return `role init lists MCP server ${server.name}, which the role does not configure`
    }
    if (server.status !== "connected") {
      return `role MCP server ${server.name} is ${server.status}, not connected`
    }
  }
  const listed = new Set(init.mcpServers.map((server) => server.name))
  const missing = configured.find((name) => !listed.has(name))
  if (missing === undefined) {
    return undefined
  }
  return `role init does not report MCP server ${missing}`
}

function configuredServers(flags: RoleFlags): string[] {
  const servers = flags.mcpConfig.mcpServers
  if (!isPlainRecord(servers)) {
    return []
  }
  return Object.keys(servers)
}

/** Fails the session when its init does not match its spec; an init with no started role fails it too. */
export function checkInit(session: Session, init: RoleInitLine): void {
  const { spec, flags } = session
  if (spec === undefined || flags === undefined) {
    failSession(session, "role init arrived before its role was started")
    return
  }
  const problem = initProblem(init, spec, flags)
  if (problem !== undefined) {
    failSession(session, problem)
    return
  }
  if (session.pendingTurn !== undefined) {
    session.pendingTurn.initValidated = true
  }
}

/** The initialize reply must name the permission mode and the pid of the process this role spawned. */
export function initializeProblem(response: JsonRecord, pid: number): string | undefined {
  const { current_permission_mode: mode, pid: reportedPid } = response
  if (mode !== ROLE_PERMISSION_MODE) {
    return `role initialize reports permission mode ${String(mode)}, not ${ROLE_PERMISSION_MODE}`
  }
  if (reportedPid !== pid) {
    return `role initialize reports pid ${String(reportedPid)}, not the spawned ${pid}`
  }
  return undefined
}
