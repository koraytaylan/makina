/**
 * State the Claude Code session API shares across its modules: the role runtime, each role session with its admissions and reservation, the session context, and the parsers of the prompt and environment inputs.
 */

import { isPlainRecord } from "@makina/core/record.ts"
import type { Confinement } from "@makina/core/roleConfinement.ts"
import type { createKeyedSerializer } from "@makina/core/sequential.ts"
import type { RoleTaskRef, TranscriptMessage } from "@makina/core/sessionShapes.ts"
import type { PromptInput, SessionApi } from "@makina/core/sessions.ts"
import type { PermissionRule } from "@makina/core/types.ts"
import type { HostRequestPayload } from "./bridgeRequests.ts"
import type { McpToolCallResult } from "./contract.ts"
import type { AgentRole } from "./roleAgentTurns.ts"
import type { ClaudePin, MainSessionFacts, RoleBridge, RoleProcess } from "./roleContract.ts"
import type { RoleSupervisor } from "./roleProcesses.ts"
import type { ClaudeSessionApi } from "./sessionApi.ts"
import { notThisSession, refusal } from "./sessionErrors.ts"

/**
 * What one way of running roles does for the session API. Each role keeps the driver it was created under, so a
 * teardown reaches it whatever is bound by then.
 */
export interface RoleDriver {
  /** Admits one turn; see {@link SessionApi.prompt}. */
  readonly prompt: (
    role: RoleSession,
    input: PromptInput,
    signal: AbortSignal,
  ) => Promise<{ id: string }>
  /** Waits for the last admitted turn; a role lost under it rejects with a lost session. */
  readonly wait: (role: RoleSession, signal: AbortSignal) => Promise<void>
  /** The role's transcript so far, each turn's prompt followed by what the turn came to. */
  readonly transcript: (role: RoleSession) => TranscriptMessage[]
  /** Stops the live turn and confirms it; a role with no live turn has nothing to stop. */
  readonly interrupt: (role: RoleSession, signal: AbortSignal) => Promise<void>
  /**
   * Drops a role's environment once it stopped, with the state its start wrote on disk; a turn still running after
   * the grace refuses. The role stays mapped, with its transcript.
   */
  readonly clearEnvironment: (context: SessionContext, sessionId: string) => Promise<void>
  /** Ends a role and removes it; a role that could not be stopped stays mapped. */
  readonly remove: (context: SessionContext, sessionId: string) => Promise<void>
  /** Ends a role at unload and removes its state once it is confirmed over. */
  readonly unload: (role: RoleSession) => Promise<void>
  /** Optional host-observed monotonic activity token or timestamp for an in-flight turn. */
  readonly activity?: (
    role: RoleSession,
    signal?: AbortSignal,
  ) => string | number | undefined | Promise<string | number | undefined>
}

/** Process-wide wiring every way of running roles shares: state, main-session facts and the queue to the mod. */
interface RoleRuntimeBase {
  /** Absolute parent of each role's private state directory, which holds its owner record, role record, rules file and its credential, or a role process's MCP config with its bridge token. */
  readonly stateRoot: string
  /**
   * Absolute paths no role may read, write or reach through its shell: the state root, which holds
   * every role's binding, credential and rules file, and the main session's bridge credential.
   */
  readonly protectedPaths: readonly string[]
  /** The main session's model and effort as the mod last reported them. */
  readonly mainFacts: () => MainSessionFacts | undefined
  /** Queues one payload for the mod; throws when the queue refuses it. */
  readonly publish: (payload: HostRequestPayload) => void
}

/** Roles as background subagents of the session: the mod runs what the driver asks. */
export interface AgentRoleRuntime extends RoleRuntimeBase {
  readonly agents: RoleDriver
  readonly roles?: undefined
}

/** Roles as one headless `claude -p` process each: processes, bridge and tool routing. */
export interface ProcessRoleRuntime extends RoleRuntimeBase {
  readonly agents?: undefined
  /** Starts, ends and records every role process; the engine's single owner of role processes. */
  readonly roles: RoleSupervisor
  readonly bridge: RoleBridge
  /** Runs one role-visible tool for the role session that called it. */
  readonly invokeTool: (
    sessionId: string,
    name: string,
    args: unknown,
    signal: AbortSignal,
  ) => Promise<McpToolCallResult>
  /** How long an admission waits for its role's process to start; absent means a third of the request deadline. */
  readonly admissionStartWaitMs?: number
}

/** The role runtime the session API drives. */
export type ClaudeRoleRuntime = AgentRoleRuntime | ProcessRoleRuntime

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
  /** The task the role works on, when its host drives the task's stages. */
  readonly task: RoleTaskRef | undefined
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
  /** How this role runs, chosen when it is created. */
  readonly driver: RoleDriver
  /** What the driver of roles as agents keeps; undefined until the role's first start, and for a process role. */
  agent: AgentRole | undefined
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
