/**
 * The answers of the role wire: what a role request came to, carried back on host_reply, so the delivery that applies
 * a request once also carries its answer. It imports only pure modules, so the mod can load it.
 */

import { hasExactKeys, isNonNegativeSafeInteger, isPlainJsonObject } from "../../core/src/record.ts"
import { isAgentId, isRoleText } from "./roleWire.ts"

/** Most characters of a refusal or failure a role answer carries, so an answer stays inside one bridge payload. */
const MAX_ROLE_REASON_CHARACTERS = 512
/** Most agents one list answer carries; live ones come first and the rest are counted in `omitted`. */
const MAX_LISTED_ROLE_AGENTS = 256

/** Where an agent's loop stands, in Claude Code's words. */
const AGENT_STATUSES = [
  "pending",
  "running",
  "waiting",
  "idle",
  "completed",
  "failed",
  "killed",
] as const
type AgentStatus = (typeof AGENT_STATUSES)[number]

/** The statuses of an agent that no longer runs. */
const ENDED_AGENT_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "killed"])

/** The kind of a denial that is a person's stop of the session: the host starts no agent until someone sends input. */
const SESSION_STOPPED_DENIAL = "session-stopped"

/** What a role request came to, carried on host_reply. */
type RoleAnswer =
  | { readonly outcome: "registered"; readonly agent: string }
  | { readonly outcome: "spawned"; readonly agentId: string; readonly model: string }
  /** The host's concurrent subagent limit is reached; the engine waits for a slot. */
  | { readonly outcome: "full" }
  /**
   * The host refused the request. The mod states the kind where the host's text arrives, whole; a denial that
   * states none, an older mod's among them, is a plain one.
   */
  | {
      readonly outcome: "denied"
      readonly reason: string
      readonly kind?: typeof SESSION_STOPPED_DENIAL
    }
  | { readonly outcome: "delivered" }
  | { readonly outcome: "stopped"; readonly status: AgentStatus | null }
  | { readonly outcome: "unconfirmed"; readonly status: AgentStatus }
  | {
      readonly outcome: "listed"
      readonly agents: readonly { readonly id: string; readonly status: AgentStatus }[]
      readonly omitted: number
    }
  | { readonly outcome: "refusals"; readonly count: number }
  /** The release of the session's build; null when the build states none. */
  | { readonly outcome: "host"; readonly release: string | null }
  | { readonly outcome: "failed"; readonly reason: string }

/** One listed role agent. */
type ListedRoleAgent = Extract<RoleAnswer, { readonly outcome: "listed" }>["agents"][number]

/** Whether a value is one of Claude Code's agent statuses. */
function isAgentStatus(value: unknown): value is AgentStatus {
  return AGENT_STATUSES.some((status) => status === value)
}

/** Whether a value is one listed agent with exactly its fields. */
function isListedAgent(value: unknown): value is ListedRoleAgent {
  return (
    isPlainJsonObject(value) &&
    hasExactKeys(value, ["id", "status"]) &&
    isAgentId(value.id) &&
    isAgentStatus(value.status)
  )
}

/** Whether a record is a list answer: its agents within their bound, and the count left out. */
function isListedAnswer(value: Record<string, unknown>): boolean {
  const { agents, omitted } = value
  return (
    Array.isArray(agents) &&
    agents.length <= MAX_LISTED_ROLE_AGENTS &&
    agents.every(isListedAgent) &&
    isNonNegativeSafeInteger(omitted)
  )
}

/** Whether a record is a denied answer: its reason, and the session's stop as its kind when it states one. */
function isDeniedAnswer(value: Record<string, unknown>): boolean {
  if (typeof value.reason !== "string") {
    return false
  }
  if (hasExactKeys(value, ["outcome", "reason"])) {
    return true
  }
  return hasExactKeys(value, ["outcome", "reason", "kind"]) && value.kind === SESSION_STOPPED_DENIAL
}

/** The answer of a settled role request, or undefined for any payload that is not exactly one. */
function parseRoleAnswer(value: unknown): RoleAnswer | undefined {
  if (!isPlainJsonObject(value)) {
    return undefined
  }
  const { handledBy: _handledBy, ...answer } = value
  if (isRoleAnswer(answer)) {
    return answer
  }
  return undefined
}

/** Whether a record, its handler left aside, is exactly an answer of its outcome. */
function isRoleAnswer(value: Record<string, unknown>): value is RoleAnswer {
  switch (value.outcome) {
    case "registered":
      return hasExactKeys(value, ["outcome", "agent"]) && isRoleText(value.agent)
    case "spawned":
      return (
        hasExactKeys(value, ["outcome", "agentId", "model"]) &&
        isAgentId(value.agentId) &&
        isRoleText(value.model)
      )
    case "full":
    case "delivered":
      return hasExactKeys(value, ["outcome"])
    case "denied":
      return isDeniedAnswer(value)
    case "failed":
      return hasExactKeys(value, ["outcome", "reason"]) && typeof value.reason === "string"
    case "stopped":
      return (
        hasExactKeys(value, ["outcome", "status"]) &&
        (value.status === null || isAgentStatus(value.status))
      )
    case "unconfirmed":
      return hasExactKeys(value, ["outcome", "status"]) && isAgentStatus(value.status)
    case "listed":
      return hasExactKeys(value, ["outcome", "agents", "omitted"]) && isListedAnswer(value)
    case "refusals":
      return hasExactKeys(value, ["outcome", "count"]) && isNonNegativeSafeInteger(value.count)
    case "host":
      return (
        hasExactKeys(value, ["outcome", "release"]) &&
        (value.release === null || isRoleText(value.release))
      )
    default:
      return false
  }
}

export type { AgentStatus, ListedRoleAgent, RoleAnswer }
export {
  ENDED_AGENT_STATUSES,
  MAX_LISTED_ROLE_AGENTS,
  MAX_ROLE_REASON_CHARACTERS,
  parseRoleAnswer,
  SESSION_STOPPED_DENIAL,
}
