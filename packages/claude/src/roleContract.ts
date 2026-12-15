/**
 * Contract of a Claude Code role process: one headless `claude -p` per role session, driven by the
 * engine over stream-json, with its tools reached through the engine's loopback MCP bridge.
 */

import type { Confinement } from "../../core/src/roleConfinement.ts"
import type { TurnOutcome } from "../../core/src/sessionShapes.ts"
import type { TokenTotals } from "../../core/src/tokenUsage.ts"
import type { PermissionRule } from "../../core/src/types.ts"
import type { McpToolCallResult } from "./contract.ts"

export const CLAUDE_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const

/** The model aliases a Claude Code model reference may name, before its optional context suffix. */
export const CLAUDE_MODEL_ALIASES = ["opus", "sonnet", "haiku", "fable"] as const

/** The one-million-token context suffix a model pin may carry; the init model does not repeat it. */
export const CONTEXT_WINDOW_SUFFIX = "[1m]"

/** Shape of a role session id: an RFC 4122 version 4 UUID in lower case, as the engine generates it. */
export const ROLE_SESSION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
/** Refusal text for a session id outside ROLE_SESSION_ID_PATTERN; every check names the session id this way. */
export const ROLE_SESSION_ID_REFUSAL = "role session id is not an RFC 4122 v4 UUID"
/** Names the role session owner in aggregated teardown failures, whether the supervisor or the session API raises them. */
export const ROLE_CLEANUP_LABEL = "claude role session"
export type ClaudeEffort = (typeof CLAUDE_EFFORT_LEVELS)[number]

/** `model` is an alias (opus, sonnet, haiku, fable, optionally with [1m]) or a full id, passed as --model. */
export interface ClaudePin {
  readonly model: string
  /** Passed as --effort. */
  readonly effort: ClaudeEffort
}

export interface RoleSpec {
  /**
   * RFC 4122 v4. A start passes --session-id unless Claude persisted the session's transcript, and --resume when it
   * did.
   */
  readonly sessionId: string
  readonly title: string
  /** Realpath of the role checkout; the spawn cwd, never the engine's cwd. */
  readonly cwd: string
  readonly pin: ClaudePin
  /** Core rules, mapped to flags by roleFlags(). */
  readonly rules: readonly PermissionRule[]
  /** executionEnvironment variables and the PATH overlay; the spawner and the rules file add the scrubbed base. */
  readonly env: Readonly<Record<string, string>>
  /** Private (0700) per-role directory: mcp config, rules file, role record, pid record. */
  readonly stateDir: string
  readonly confinement: Confinement | undefined
  /** Role HTTP MCP endpoint and its bearer token. */
  readonly bridge: { readonly url: string; readonly token: string }
  /** State dirs and the bridge token file: tmpfs-masked inside a sandboxed Bash. */
  readonly maskPaths: readonly string[]
}

export type RoleEvent =
  | {
      readonly kind: "assistant"
      readonly messageId: string
      readonly text: string
      readonly model: string
      readonly stopReason: string | null
      /** The usage this message reports; a turn that ends without a result total is billed from these. */
      readonly tokens: TokenTotals
      /** Set when Claude wrote this message as an API failure rather than a model reply. */
      readonly error?: string
      /** Set when that failure is a lost provider connection, which no provider answered. */
      readonly transportFailure?: true
    }
  | {
      readonly kind: "turn"
      readonly admissionId: string
      readonly outcome: TurnOutcome
      readonly error: string | undefined
      readonly tokens: TokenTotals
      /** Set when the process exited under the turn without a result: the turn is lost, not answered. */
      readonly lostToExit?: boolean
    }
  | {
      readonly kind: "compaction"
      readonly eventId: string
      readonly trigger: "auto" | "manual"
      readonly preTokens: number | undefined
    }
  | { readonly kind: "exit"; readonly code: number | null; readonly signal: string | null }

/** One turn's settlement event in the role event record. */
export type TurnEvent = Extract<RoleEvent, { kind: "turn" }>

/** One assistant message in the role event record. */
export type AssistantEvent = Extract<RoleEvent, { kind: "assistant" }>

/** The exit event of a role process, the last event of its record. */
export type ExitEvent = Extract<RoleEvent, { kind: "exit" }>

export interface RoleProcess {
  readonly sessionId: string
  /** Spawns claude -p in a detached process group; resolves once the initialize reply is validated, and each stream init is validated with the first turn. */
  start: (spec: RoleSpec, signal: AbortSignal) => Promise<void>
  /** Writes one stdin user message within the signal and a bounded deadline; one turn is in flight at a time. */
  send: (admissionId: string, text: string, signal: AbortSignal) => Promise<void>
  awaitTurn: (admissionId: string, signal: AbortSignal) => Promise<TurnEvent>
  /** Append-only; the source of context(). */
  events: () => readonly RoleEvent[]
  /** control_request interrupt; resolves on a successful control_response. */
  interrupt: (signal: AbortSignal) => Promise<void>
  /** Idle: stdin close. A running tool is interrupted, then SIGTERM after graceMs; the group is killed. */
  close: (graceMs: number) => Promise<void>
  readonly exited: Promise<ExitEvent>
  /** Whether the exit is signalled, even before `exited` settles; such a process is leaving, not live. */
  readonly exiting: () => boolean
  /** Timestamp of the most recent stream or turn activity observed for this process. */
  readonly lastActivityAt?: () => number
}

/** Tests inject a stub for the executable; production passes `ROLE_EXECUTABLE` (`roleHomeTrees.ts`). */
export type CreateRoleProcess = (executable: string) => RoleProcess

/** Invokes one role-visible tool with the role's arguments and abort signal. */
export type RoleToolInvoker = (
  name: string,
  args: unknown,
  signal: AbortSignal,
) => Promise<McpToolCallResult>

/** Role HTTP MCP endpoint, served by the engine on 127.0.0.1 (random port), one bearer per role. */
export interface RoleBridge {
  readonly url: string
  /** The token maps to sessionId; tools/list shows only `tools`, and tools/call on any other name is refused. */
  register: (entry: { sessionId: string; tools: readonly string[]; invoke: RoleToolInvoker }) => {
    token: string
  }
  unregister: (sessionId: string) => void
  close: () => Promise<void>
}

/** Pure mapping of one role's rules to the claude command line and its files (built in roleSettings.ts). */
export interface RoleFlags {
  /** e.g. mcp__makina__task, ToolSearch, Read, Grep, Glob. */
  readonly allowedTools: readonly string[]
  /** Every built-in tool not allowed, taken from BUILT_IN_TOOLS. */
  readonly disallowedTools: readonly string[]
  /** --settings content: the PreToolUse command hook, no cross-session wake-ups and an empty plugin folder list. */
  readonly settings: Readonly<Record<string, unknown>>
  /** Read by the hook through the MAKINA_ROLE_RULES environment variable; it holds the role's shell environment. */
  readonly rulesFile: Readonly<Record<string, unknown>>
  /** {"mcpServers":{"makina":{"type":"http",...}}} */
  readonly mcpConfig: Readonly<Record<string, unknown>>
}

/** Main-session facts the mod posts over the bridge (host_facts). */
export interface MainSessionFacts {
  /** $.session.model() in the host grammar. */
  readonly model: string | undefined
  /** turn.step effort. */
  readonly effort: string | undefined
}
