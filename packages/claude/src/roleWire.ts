/**
 * The requests of the role wire: what the engine queues for the mod (register a type, spawn, send, stop, list) and
 * their guards. A role's prompt or an agent spec can far outgrow one bridge payload, so each crosses as a private file
 * the mod reads. It imports only pure modules, so the mod can load it.
 */

import { AGENT_ID_PATTERN } from "../../claude-guard/hooks/guardSupport.ts"
import { hasExactKeys, isNonNegativeSafeInteger, isPlainJsonObject } from "../../core/src/record.ts"
import { isBoundedNonEmptyString } from "./bridgeGuards.ts"
import type { BridgeJson } from "./bridgeProtocol.ts"

/** The tool a subagent hands its final report back with, in the modes that offer it. */
const HANDBACK_TOOL = "SubagentHandback"

/** Longest absolute path, admission id or agent text a role request names. */
const MAX_ROLE_TEXT_LENGTH = 4096
/** A registered type's definition, read from the file `role.register` names. */
interface RoleAgentSpec {
  readonly name: string
  readonly description: string
  readonly prompt: string
  readonly tools: readonly string[]
  readonly disallowedTools: readonly string[]
  readonly model: string
  readonly effort: string
  readonly permissionMode: string
  readonly omitClaudeMd: true
  readonly hooks: Readonly<Record<string, BridgeJson>>
}

/** Registers the agent type the file holds. */
interface RoleRegisterRequest {
  readonly kind: "role.register"
  readonly specFile: string
}

/** Starts one role agent; `ceiling` is the host's concurrent subagent limit the mod holds it to. */
interface RoleSpawnRequest {
  readonly kind: "role.spawn"
  readonly admissionId: string
  readonly type: string
  readonly description: string
  readonly promptFile: string
  readonly ceiling: number
}

/** Delivers one later turn to a role agent. */
interface RoleSendRequest {
  readonly kind: "role.send"
  readonly admissionId: string
  readonly agentId: string
  readonly promptFile: string
}

/** Stops a role agent and confirms the host no longer runs it. */
interface RoleStopRequest {
  readonly kind: "role.stop"
  readonly agentId: string
}

/** Lists the session's role agents. */
interface RoleListRequest {
  readonly kind: "role.list"
}

/** Counts the tool calls refused in a role agent's transcript, which is what the start probe proves. */
interface RoleRefusalsRequest {
  readonly kind: "role.refusals"
  readonly agentId: string
}

/** Names the host build the session runs on. */
interface RoleHostRequest {
  readonly kind: "role.host"
}

/** One role request the engine queues for the mod. */
type RoleRequestPayload =
  | RoleRegisterRequest
  | RoleSpawnRequest
  | RoleSendRequest
  | RoleStopRequest
  | RoleListRequest
  | RoleRefusalsRequest
  | RoleHostRequest

/** Whether a value is a string of at most the role text bound. */
function isRoleText(value: unknown): value is string {
  return isBoundedNonEmptyString(value, MAX_ROLE_TEXT_LENGTH)
}

/** Whether a value is an absolute path a request names. */
function isRolePath(value: unknown): value is string {
  return isRoleText(value) && value.startsWith("/")
}

/** Whether a value is an agent id the host can have issued. */
function isAgentId(value: unknown): value is string {
  return typeof value === "string" && AGENT_ID_PATTERN.test(value)
}

/** Whether a value is a positive safe integer. */
function isPositiveCount(value: unknown): value is number {
  return isNonNegativeSafeInteger(value) && value > 0
}

/** Whether a value is a list of tool names. */
function isToolList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every(isRoleText)
}

/** Whether a value is exactly an agent spec the mod may register. */
function isRoleAgentSpec(value: unknown): value is RoleAgentSpec {
  if (
    !(
      isPlainJsonObject(value) &&
      hasExactKeys(value, [
        "name",
        "description",
        "prompt",
        "tools",
        "disallowedTools",
        "model",
        "effort",
        "permissionMode",
        "omitClaudeMd",
        "hooks",
      ])
    )
  ) {
    return false
  }
  return (
    isRoleText(value.name) &&
    isRoleText(value.description) &&
    typeof value.prompt === "string" &&
    isToolList(value.tools) &&
    isToolList(value.disallowedTools) &&
    isRoleText(value.model) &&
    isRoleText(value.effort) &&
    isRoleText(value.permissionMode) &&
    value.omitClaudeMd === true &&
    isPlainJsonObject(value.hooks)
  )
}

/** Whether a record is a spawn request with exactly its fields. */
function isSpawnRequest(value: Record<string, unknown>): boolean {
  return (
    hasExactKeys(value, ["kind", "admissionId", "type", "description", "promptFile", "ceiling"]) &&
    isRoleText(value.admissionId) &&
    isRoleText(value.type) &&
    isRoleText(value.description) &&
    isRolePath(value.promptFile) &&
    isPositiveCount(value.ceiling)
  )
}

/** Whether a record is a send request with exactly its fields. */
function isSendRequest(value: Record<string, unknown>): boolean {
  return (
    hasExactKeys(value, ["kind", "admissionId", "agentId", "promptFile"]) &&
    isRoleText(value.admissionId) &&
    isAgentId(value.agentId) &&
    isRolePath(value.promptFile)
  )
}

/** Whether a value is one role request with exactly the fields of its kind. */
function isRoleRequestPayload(value: unknown): value is RoleRequestPayload {
  if (!isPlainJsonObject(value)) {
    return false
  }
  switch (value.kind) {
    case "role.register":
      return hasExactKeys(value, ["kind", "specFile"]) && isRolePath(value.specFile)
    case "role.spawn":
      return isSpawnRequest(value)
    case "role.send":
      return isSendRequest(value)
    case "role.stop":
    case "role.refusals":
      return hasExactKeys(value, ["kind", "agentId"]) && isAgentId(value.agentId)
    case "role.list":
    case "role.host":
      return hasExactKeys(value, ["kind"])
    default:
      return false
  }
}

export type { RoleAgentSpec, RoleRequestPayload, RoleSendRequest, RoleSpawnRequest }
export {
  HANDBACK_TOOL,
  isAgentId,
  isPositiveCount,
  isRoleAgentSpec,
  isRolePath,
  isRoleRequestPayload,
  isRoleText,
}
