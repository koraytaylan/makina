import { BEARER_SCHEME, ROLE_SESSION_HEADER } from "../src/claude/bridgeProtocol.ts"
import type { McpToolCallResult, McpToolDefinition } from "../src/claude/contract.ts"
import { createRoleBridge } from "../src/claude/roleBridge.ts"
import type { RoleBridge, RoleToolInvoker } from "../src/claude/roleContract.ts"
import { within } from "./timing.ts"

/** The tools the engine installs in the role bridge suites. */
const DEFINITIONS: readonly McpToolDefinition[] = [
  { name: "task", description: "run a task", inputSchema: { type: "object" } },
  { name: "verify", description: "run the checks", inputSchema: { type: "object" } },
  { name: "status", description: "report status", inputSchema: { type: "object" } },
]

/** Bound on any promise a test awaits, so a hung endpoint fails the test instead of stalling it. */
const AWAIT_BOUND_MS = 2000
/** Attempts and interval of the polls that wait for a role's invoker to start. */
const POLL_ATTEMPTS = 200
const POLL_INTERVAL_MS = 2
/** Protocol revisions: the newest one the server speaks, an older one it speaks, and one it does not. */
const NEWEST_REVISION = "2025-06-18"
const OLDER_REVISION = "2024-11-05"
const UNKNOWN_REVISION = "1999-01-01"
/** JSON-RPC code of an invalid-params protocol error, which an unknown tool name yields. */
const INVALID_PARAMS = -32_602
/** Hex characters of a role bearer token, which the engine mints as 32 random bytes. */
const TOKEN_HEX_LENGTH = 64
/** A bearer token of the right shape that no role holds. */
const UNKNOWN_TOKEN = "0".repeat(TOKEN_HEX_LENGTH)
/** A tools/list request body, the simplest message a role sends. */
const LIST_BODY = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })

/** A role's credentials as the bridge issued them. */
interface Role {
  readonly token: string
  readonly sessionId: string
}

/** One tools/call an invoker received. */
interface Call {
  readonly name: string
  readonly args: unknown
  readonly signal: AbortSignal
}

/** The JSON-RPC answer of one request: its result or its error. */
interface Answer {
  readonly result?: McpToolCallResult & { readonly tools?: { readonly name: string }[] }
  readonly error?: { readonly code: number; readonly message: string }
}

/** Bridges a test opened, closed afterwards so no listener outlives its test. */
const bridges: RoleBridge[] = []

/** An invoker that records each call and answers with `text`. */
function recordingInvoker(calls: Call[], text = "done"): RoleToolInvoker {
  return (name, args, signal) => {
    calls.push({ name, args, signal })
    const result: McpToolCallResult = { content: [{ type: "text", text }], isError: false }
    return Promise.resolve(result)
  }
}

/** Opens a role bridge over DEFINITIONS and tracks it for closing. */
function openBridge(): RoleBridge {
  const bridge = createRoleBridge(() => DEFINITIONS)
  bridges.push(bridge)
  return bridge
}

/** Closes every bridge the suite opened; each suite calls it from afterEach. */
async function closeBridges(): Promise<void> {
  await Promise.all(bridges.splice(0).map((bridge) => bridge.close()))
}

/** One request to a URL, bounded so a hung endpoint fails the test. */
function send(
  url: string,
  init: {
    readonly method?: string
    readonly headers?: Record<string, string>
    readonly body?: string
  },
): Promise<Response> {
  return within(fetch(url, init), "bridge request", AWAIT_BOUND_MS)
}

/** Headers of a role's request: its bearer token and, when known, the session header of that token. */
function roleHeaders(token: string, sessionId?: string): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    authorization: `${BEARER_SCHEME} ${token}`,
  }
  if (sessionId !== undefined) {
    headers[ROLE_SESSION_HEADER] = sessionId
  }
  return headers
}

/** One JSON-RPC request to the role route, carrying a role's credentials. */
function rpc(bridge: RoleBridge, role: Role, message: Record<string, unknown>): Promise<Response> {
  return send(bridge.url, {
    method: "POST",
    headers: roleHeaders(role.token, role.sessionId),
    body: JSON.stringify({ jsonrpc: "2.0", ...message }),
  })
}

/** Sends one request and reads its JSON answer. */
async function answerOf(pending: Promise<Response>): Promise<Answer> {
  const response = await within(pending, "role request", AWAIT_BOUND_MS)
  return (await response.json()) as Answer
}

/** Runs the initialize handshake a role's MCP client performs before any other request. */
function initialize(
  bridge: RoleBridge,
  role: Role,
  protocolVersion = NEWEST_REVISION,
): Promise<Answer> {
  return answerOf(
    rpc(bridge, role, {
      id: 0,
      method: "initialize",
      params: { protocolVersion, capabilities: {}, clientInfo: { name: "test", version: "0" } },
    }),
  )
}

/** The tool names a role's tools/list advertises, after its handshake. */
async function advertisedNames(bridge: RoleBridge, role: Role): Promise<string[]> {
  await initialize(bridge, role)
  const answer = await answerOf(rpc(bridge, role, { id: 1, method: "tools/list" }))
  return (answer.result?.tools ?? []).map((tool) => tool.name)
}

/** The answer to one tools/call, after its handshake. */
async function callTool(
  bridge: RoleBridge,
  role: Role,
  name: string,
  args: Record<string, unknown>,
): Promise<Answer> {
  await initialize(bridge, role)
  return answerOf(
    rpc(bridge, role, { id: 2, method: "tools/call", params: { name, arguments: args } }),
  )
}

export type { Answer, Call, Role }
export {
  AWAIT_BOUND_MS,
  advertisedNames,
  answerOf,
  callTool,
  closeBridges,
  DEFINITIONS,
  INVALID_PARAMS,
  initialize,
  LIST_BODY,
  NEWEST_REVISION,
  OLDER_REVISION,
  openBridge,
  POLL_ATTEMPTS,
  POLL_INTERVAL_MS,
  recordingInvoker,
  roleHeaders,
  rpc,
  send,
  UNKNOWN_REVISION,
  UNKNOWN_TOKEN,
}
