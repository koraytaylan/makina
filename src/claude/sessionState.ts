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
  /** Absolute parent of each role's private state directory, which holds its owner record, role record, rules file and MCP config (that config carries the role's bridge token). */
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
  /** How long an admission waits for its role's process to start; absent means a third of the request deadline. */
  readonly admissionStartWaitMs?: number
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
  /** Closes every role process, drops its bridge registration and removes its state directory once its close succeeded. */
  readonly dispose: () => Promise<void>
}

export interface TurnAdmission {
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

/**
 * A turn admitted while its role's process is still starting. The start (the link check, the spawn and the
 * initialize handshake) runs here rather than inside the admission request, so its own bounds govern it and the
 * host's request deadline does not. It settles once the turn is sent (it then becomes an admission) or the start
 * failed; a failure stays recorded until the turn's wait reads it.
 */
export interface PendingStart {
  readonly id: string
  readonly controller: AbortController
  settled: Promise<void>
  /** Set when the start failed; the turn's wait reports it. */
  failure: unknown
  /** Set when an interrupt cancelled the start, so the turn's wait reports an interrupted turn. */
  interrupted: boolean
  /**
   * Set once the process started and the turn is being written: an interrupt then reaches the process as for any
   * sent turn, rather than aborting the write, which would kill a healthy process.
   */
  sending: boolean
}

export interface RoleSession extends RoleReservation {
  readonly sessionId: string
  environment: Readonly<Record<string, string>> | undefined
  bridge: RoleBridge | undefined
  bridgeToken: string | undefined
  stateDir: string | undefined
  /** The supervisor that launched this role's processes, once one has started it. */
  roles: RoleSupervisor | undefined
  readonly admissions: TurnAdmission[]
  /** The turn admitted while the role's process starts, until it is sent or its failure is read. */
  pending: PendingStart | undefined
}

export function requireTitle(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw refusal("a session title must be a non-empty string")
  }
  return value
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
