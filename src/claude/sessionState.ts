/**
 * State the Claude Code session API shares across its modules: the role runtime, each role session with its admissions and reservation, the session context, and the parsers of the prompt and environment inputs.
 */

import { isPlainRecord } from "../record.ts"
import type { Confinement } from "../roleConfinement.ts"
import type { createKeyedSerializer } from "../sequential.ts"
import type { SessionApi } from "../sessions.ts"
import type { PermissionRule } from "../types.ts"
import type { HostRequestPayload } from "./bridgeRequests.ts"
import type { McpToolCallResult } from "./contract.ts"
import type { ClaudePin, MainSessionFacts, RoleBridge, RoleProcess } from "./roleContract.ts"
import type { RoleSupervisor } from "./roleProcesses.ts"
import type { ClaudeSessionApi } from "./sessionApi.ts"
import { notThisSession, refusal } from "./sessionErrors.ts"

/** Process-wide wiring of the role runtime: processes, bridge, tool routing and main-session facts. */
export interface ClaudeRoleRuntime {
  /** Starts, ends and records every role process; the engine's single owner of role processes. */
  readonly roles: RoleSupervisor
  readonly bridge: RoleBridge
  /** Absolute parent of each role's private state directory, which holds its stream log, rules file and MCP config (that config carries the role's bridge token). */
  readonly stateRoot: string
  /**
   * Absolute paths no role may read, write or reach through its shell: the state root, which holds
   * every role's bridge token and rules file, and the main session's bridge credential.
   */
  readonly protectedPaths: readonly string[]
  /** Runs one role-visible tool for the role session that called it. */
  readonly invokeTool: (
    sessionId: string,
    name: string,
    args: unknown,
    signal: AbortSignal,
  ) => Promise<McpToolCallResult>
  /** The main session's model and effort as the mod last reported them. */
  readonly mainFacts: () => MainSessionFacts | undefined
  /** Queues one payload for the mod's bridge poll; throws when the queue refuses it. */
  readonly publish: (payload: HostRequestPayload) => void
}

/** The main session this engine answers for and the directory it reports. */
export interface ClaudeSessionConfig {
  /** The main session's id, or undefined when Claude provided none. */
  readonly sessionId: string | undefined
  /** The main session's directory, reported as its location. */
  readonly projectDir: string
}

/** The SessionApi plus the teardown the engine runs when its instance unloads. */
export interface ClaudeSessionHost {
  readonly api: ClaudeSessionApi
  /** Closes every role process and drops its bridge registration; state directories stay for inspection. */
  readonly dispose: () => Promise<void>
}

export interface Admission {
  readonly id: string
  readonly text: string
  /** Index in allEvents() of this turn's first event; the turn's events run to the next admission's start. */
  readonly start: number
  /** The process the turn was sent to; a restart after it exits leaves this turn with its process. */
  readonly process: RoleProcess
}

/** The validated fields a create reserves, before the role has any process or registration. */
export interface RoleReservation {
  title: string
  /** The checkout exactly as the core named it; move and environment compare against it. */
  readonly checkout: string
  readonly confinement: Confinement
  readonly pin: ClaudePin
  readonly rules: readonly PermissionRule[]
}

export interface RoleSession extends RoleReservation {
  readonly sessionId: string
  environment: Readonly<Record<string, string>> | undefined
  bridge: RoleBridge | undefined
  bridgeToken: string | undefined
  stateDir: string | undefined
  /** The supervisor that launched this role's processes, once one has started it. */
  roles: RoleSupervisor | undefined
  readonly admissions: Admission[]
}

export function requireTitle(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw refusal("a session title must be a non-empty string")
  }
  return value
}

export function isPermissionRule(value: unknown): value is PermissionRule {
  return (
    isPlainRecord(value) &&
    typeof value.action === "string" &&
    typeof value.resource === "string" &&
    (value.effect === "allow" || value.effect === "deny")
  )
}

export function isStringRecord(value: unknown): value is Record<string, string> {
  return isPlainRecord(value) && Object.values(value).every((entry) => typeof entry === "string")
}

/** Session-method state of one engine instance: its main session, its roles and their serializer. */
export interface SessionContext {
  readonly config: ClaudeSessionConfig
  readonly roles: Map<string, RoleSession>
  readonly serial: ReturnType<typeof createKeyedSerializer>
}

export function ownedRole(context: SessionContext, sessionId: string): RoleSession {
  const role = context.roles.get(sessionId)
  if (role === undefined) {
    throw notThisSession()
  }
  return role
}

export type EnvironmentInput = Parameters<NonNullable<SessionApi["environment"]>>[0]
