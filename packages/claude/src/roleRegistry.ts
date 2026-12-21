/**
 * Registry of the Claude Code role bridge: one entry per live role process, keyed by its session id
 * and found by its bearer token. Each entry carries its own MCP protocol over exactly the tools the
 * role was registered for, so tools/list shows only those and tools/call reaches only those. The
 * registry also holds the main session's model and effort that the mod posts. It mints tokens with
 * node:crypto, so it is engine-only and the mod never imports it.
 */

import { timingSafeEqual } from "node:crypto"
import { asRefusal } from "@makina/core/errorMessage.ts"
import { isPlainRecord } from "@makina/core/record.ts"
import { tellStateChange } from "@makina/core/stateChange.ts"
import {
  BEARER_SCHEME,
  BRIDGE_HELLO_TOOL,
  bridgeRefusal,
  type HostFactsResult,
} from "./bridgeProtocol.ts"
import { assertUniqueNames, type McpToolDefinition } from "./contract.ts"
import { newCredential } from "./credential.ts"
import { createMcpProtocol, ENGINE_SERVER_INFO, type McpProtocol } from "./mcpProtocol.ts"
import {
  type MainSessionFacts,
  ROLE_SESSION_ID_PATTERN,
  ROLE_SESSION_ID_REFUSAL,
  type RoleBridge,
} from "./roleContract.ts"

/** Longest model or effort text the facts bridge accepts; a longer one is refused as invalid-arguments. */
const MAX_FACT_LENGTH = 128
/** The exact fields of a host_facts call. */
const FACT_FIELDS = ["model", "effort"] as const
/** Refusal text of any request whose bearer credential is missing or wrong: the body of every HTTP 401. */
const UNAUTHORIZED_MESSAGE = "the connection key is missing or wrong"
/** Refusal text of a host_facts call whose body is not the exact, bounded text fields. */
const FACTS_INVALID_MESSAGE = `facts request must be exactly model and effort, each text of 1 to ${MAX_FACT_LENGTH} characters`
/** Shape of the Authorization header: the Bearer scheme and one token with no spaces. */
const BEARER_PATTERN = new RegExp(`^${BEARER_SCHEME} (\\S+)$`, "u")

/** One registration as the role bridge receives it. */
type RoleRegistration = Parameters<RoleBridge["register"]>[0]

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
  readonly record: (args: unknown) => HostFactsResult
  readonly current: () => MainSessionFacts
}

/**
 * The credentials the role hook stamps on a role agent's calls: each one names the role whose session the call runs
 * in. It is a role's identity and no more, since a role agent's calls reach the engine over the main session's server.
 */
interface RoleCredentials {
  /** Mints the credential of a role and returns it; a role holds one at a time. */
  readonly add: (roleId: string) => string
  /** Forgets a role's credential; an unknown role is a no-op. */
  readonly remove: (roleId: string) => void
  /** The role a credential belongs to, comparing every credential in constant time. */
  readonly roleOf: (credential: string) => string | undefined
}

/** Whether two token strings are equal, compared in constant time over their bytes. */
function tokensEqual(given: string, expected: string): boolean {
  const left = new TextEncoder().encode(given)
  const right = new TextEncoder().encode(expected)
  return left.length === right.length && timingSafeEqual(left, right)
}

/** The token an Authorization header carries under the Bearer scheme, or undefined for any other header. */
function bearerToken(header: string | null): string | undefined {
  if (header === null) {
    return undefined
  }
  return BEARER_PATTERN.exec(header)?.[1]
}

/** Whether an Authorization header carries exactly the expected bearer credential, compared in constant time. */
function bearerMatches(header: string | null, expected: string): boolean {
  const given = bearerToken(header)
  return given !== undefined && tokensEqual(given, expected)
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
    throw new Error(asRefusal(ROLE_SESSION_ID_REFUSAL))
  }
  assertUniqueNames("role session", new Set(entries.keys()), [sessionId])
  if (typeof invoke !== "function") {
    throw new TypeError(`role session ${sessionId} has no tool invoker`)
  }
  if (tools.includes(BRIDGE_HELLO_TOOL)) {
    throw new Error(`bridge tool ${BRIDGE_HELLO_TOOL} cannot be offered to a role`)
  }
  assertUniqueNames("role tool", new Set(), tools)
  const offered = definitions.filter((definition) => tools.includes(definition.name))
  const missing = tools.find((name) => !offered.some((definition) => definition.name === name))
  if (missing !== undefined) {
    // No retry installs a tool, so this is the role's settings to fix, not a failed delivery.
    throw new Error(asRefusal(`role tool ${missing} is not an installed tool`))
  }
  return offered
}

/** Creates an empty credential store; each engine keeps one. */
function createRoleCredentials(): RoleCredentials {
  const credentials = new Map<string, string>()
  return {
    add: (roleId) => {
      const credential = newCredential()
      credentials.set(roleId, credential)
      return credential
    },
    remove: (roleId) => {
      credentials.delete(roleId)
    },
    roleOf: (given) => {
      let found: string | undefined
      for (const [roleId, credential] of credentials) {
        if (tokensEqual(given, credential)) {
          found = roleId
        }
      }
      return found
    },
  }
}

/** Creates one registry whose role protocols advertise the tools `definitions` returns. */
function createRoleRegistry(definitions: () => readonly McpToolDefinition[]): RoleRegistry {
  const entries = new Map<string, RoleEntry>()
  return {
    add: (registration) => {
      const offered = validateRegistration(registration, definitions(), entries)
      const token = newCredential()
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
 * The model and effort of a host_facts call, or undefined when its body is not exactly the two
 * fields, each a bounded text.
 */
function factsFields(args: unknown): MainSessionFacts | undefined {
  if (!isPlainRecord(args)) {
    return undefined
  }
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
    record: (args) => {
      const facts = factsFields(args)
      if (facts === undefined) {
        return bridgeRefusal("invalid-arguments", FACTS_INVALID_MESSAGE)
      }
      const changed = facts.model !== recorded.model || facts.effort !== recorded.effort
      recorded = facts
      if (changed) {
        tellStateChange()
      }
      return { ok: true, changed }
    },
    current: () => ({ ...recorded }),
  }
}

export type { MainSessionFactsStore, RoleCredentials, RoleEntry, RoleRegistry }
export {
  bearerMatches,
  bearerToken,
  createMainSessionFacts,
  createRoleCredentials,
  createRoleRegistry,
  FACTS_INVALID_MESSAGE,
  MAX_FACT_LENGTH,
  UNAUTHORIZED_MESSAGE,
}
