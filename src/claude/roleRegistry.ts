/**
 * Registry of the Claude Code role bridge: one entry per live role process, keyed by its session id
 * and found by its bearer token. Each entry carries its own MCP protocol over exactly the tools the
 * role was registered for, so tools/list shows only those and tools/call reaches only those. The
 * registry also holds the main session's model and effort that the mod posts. It mints tokens with
 * node:crypto, so it is engine-only and the mod never imports it.
 */

import { randomBytes, timingSafeEqual } from "node:crypto"
import { isPlainRecord } from "../record.ts"
import { BRIDGE_TOOL_NAMES, type BridgeRefusal, bridgeRefusal } from "./bridgeProtocol.ts"
import { assertUniqueNames, type McpToolDefinition } from "./contract.ts"
import { createMcpProtocol, ENGINE_SERVER_INFO, type McpProtocol } from "./mcpProtocol.ts"
import type { MainSessionFacts, RoleBridge } from "./roleContract.ts"

/** Random bytes behind each role's bearer token. */
const ROLE_TOKEN_BYTES = 32
/** Shape of a role session id: an RFC 4122 version 4 UUID in lower case. */
const ROLE_SESSION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
/** Longest model or effort text the facts bridge accepts; a longer one is refused as invalid-arguments. */
const MAX_FACT_LENGTH = 128
/** The exact fields of a host_facts call: the two facts and the bridge token. */
const FACT_FIELDS = ["model", "effort", "token"] as const
/** Refusal text of a host_facts call without the bridge token. */
const UNAUTHORIZED_MESSAGE = "bridge token missing or wrong"
/** Refusal text of a host_facts call whose arguments are not the exact, bounded text fields. */
const FACTS_INVALID_MESSAGE = `host_facts arguments must be exactly model and effort text of 1 to ${MAX_FACT_LENGTH} characters`

/** One registration as the role bridge receives it. */
type RoleRegistration = Parameters<RoleBridge["register"]>[0]

/** Result of host_facts: whether the recorded facts changed, or the refusal. */
type HostFactsResult = { readonly ok: true; readonly changed: boolean } | BridgeRefusal

/** A live role's bridge state: its token, its protocol, its abort handle and its in-flight count. */
interface RoleEntry {
  readonly sessionId: string
  readonly token: string
  readonly protocol: McpProtocol
  /** Aborted on unregister or close, which cancels every call the role has in flight. */
  readonly stop: AbortController
  /** Requests this role has in flight at the HTTP layer; the bridge bounds it. */
  inFlight: number
}

/** The registry the role bridge serves from. */
interface RoleRegistry {
  /** Validates the registration, then stores it under a fresh bearer token. */
  readonly add: (registration: RoleRegistration) => { readonly token: string }
  /** Removes one role and cancels its calls; an unknown session id is a no-op. */
  readonly remove: (sessionId: string) => void
  /** Finds the role a bearer token belongs to, comparing every token in constant time. */
  readonly byToken: (token: string) => RoleEntry | undefined
  /** Removes every role. */
  readonly clear: () => void
}

/** The main session's facts as the store holds them; `current` returns a copy. */
interface MainSessionFactsStore {
  /** Records the facts a host_facts call carries; a refusal leaves the store unchanged. */
  readonly record: (args: unknown, expectedToken: string) => HostFactsResult
  readonly current: () => MainSessionFacts
}

/** Whether two token strings are equal, compared in constant time over their bytes. */
function tokensEqual(given: string, expected: string): boolean {
  const left = new TextEncoder().encode(given)
  const right = new TextEncoder().encode(expected)
  return left.length === right.length && timingSafeEqual(left, right)
}

/**
 * Checks one registration against the live roles and the installed tool definitions. Every check
 * runs before the registry changes, and each refusal names what was wrong.
 *
 * @returns The definitions of the offered tools, in installed order.
 */
function validateRegistration(
  registration: RoleRegistration,
  definitions: readonly McpToolDefinition[],
  entries: ReadonlyMap<string, RoleEntry>,
): readonly McpToolDefinition[] {
  const { sessionId, tools, invoke } = registration
  if (!ROLE_SESSION_ID_PATTERN.test(sessionId)) {
    throw new Error("role session id is not an RFC 4122 version 4 UUID")
  }
  assertUniqueNames("role session", new Set(entries.keys()), [sessionId])
  if (typeof invoke !== "function") {
    throw new TypeError(`role session ${sessionId} has no tool invoker`)
  }
  for (const name of tools) {
    if ((BRIDGE_TOOL_NAMES as readonly string[]).includes(name)) {
      throw new Error(`bridge tool ${name} cannot be offered to a role`)
    }
  }
  assertUniqueNames("role tool", new Set(), tools)
  const offered = definitions.filter((definition) => tools.includes(definition.name))
  const missing = tools.find((name) => !offered.some((definition) => definition.name === name))
  if (missing !== undefined) {
    throw new Error(`role tool ${missing} is not an installed tool`)
  }
  return offered
}

/** Creates one registry whose role protocols advertise the tools `definitions` returns. */
function createRoleRegistry(definitions: () => readonly McpToolDefinition[]): RoleRegistry {
  const entries = new Map<string, RoleEntry>()
  return {
    add: (registration) => {
      const offered = validateRegistration(registration, definitions(), entries)
      const token = randomBytes(ROLE_TOKEN_BYTES).toString("hex")
      const stop = new AbortController()
      const { invoke, sessionId } = registration
      const protocol = createMcpProtocol({
        serverInfo: ENGINE_SERVER_INFO,
        tools: offered,
        callTool: (name, input, signal) =>
          invoke(name, input, AbortSignal.any([signal, stop.signal])),
      })
      entries.set(sessionId, { sessionId, token, protocol, stop, inFlight: 0 })
      return { token }
    },
    remove: (sessionId) => {
      const entry = entries.get(sessionId)
      if (entry !== undefined) {
        entries.delete(sessionId)
        entry.stop.abort()
      }
    },
    byToken: (token) => {
      let found: RoleEntry | undefined
      for (const entry of entries.values()) {
        if (tokensEqual(token, entry.token)) {
          found = entry
        }
      }
      return found
    },
    clear: () => {
      for (const sessionId of [...entries.keys()]) {
        const entry = entries.get(sessionId)
        entries.delete(sessionId)
        entry?.stop.abort()
      }
    },
  }
}

/** Whether a value is a model or effort text the facts bridge accepts. */
function isFactText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_FACT_LENGTH
}

/**
 * The model and effort of a host_facts call, or undefined when the arguments are not exactly the
 * three fields with bounded text for both facts.
 */
function factsFields(args: Record<string, unknown>): MainSessionFacts | undefined {
  const exact =
    Object.keys(args).length === FACT_FIELDS.length &&
    FACT_FIELDS.every((key) => Object.hasOwn(args, key))
  if (!exact) {
    return undefined
  }
  const { model, effort } = args
  if (!(isFactText(model) && isFactText(effort))) {
    return undefined
  }
  return { model, effort }
}

/** Creates the empty facts store; the engine keeps one per bridge. */
function createMainSessionFacts(): MainSessionFactsStore {
  let recorded: MainSessionFacts = { model: undefined, effort: undefined }
  return {
    record: (args, expectedToken) => {
      if (!(isPlainRecord(args) && typeof args.token === "string")) {
        return bridgeRefusal("unauthorized", UNAUTHORIZED_MESSAGE)
      }
      if (!tokensEqual(args.token, expectedToken)) {
        return bridgeRefusal("unauthorized", UNAUTHORIZED_MESSAGE)
      }
      const facts = factsFields(args)
      if (facts === undefined) {
        return bridgeRefusal("invalid-arguments", FACTS_INVALID_MESSAGE)
      }
      const changed = facts.model !== recorded.model || facts.effort !== recorded.effort
      recorded = facts
      return { ok: true, changed }
    },
    current: () => ({ ...recorded }),
  }
}

export type { HostFactsResult, MainSessionFactsStore, RoleEntry, RoleRegistration, RoleRegistry }
export {
  createMainSessionFacts,
  createRoleRegistry,
  FACTS_INVALID_MESSAGE,
  MAX_FACT_LENGTH,
  UNAUTHORIZED_MESSAGE,
}
