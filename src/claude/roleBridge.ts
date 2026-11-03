/**
 * Loopback HTTP MCP endpoint the role processes reach through their --mcp-config. It listens on
 * 127.0.0.1 at a random port and answers each request in order: the bearer token (401 when it is
 * missing, malformed or unknown), the role's session header (403 when it does not match the token's
 * role), the route (404), the method (405) and the role's in-flight bound (429). The server refuses a
 * body past the line cap with 413 before any of those checks run, so that bound precedes them all.
 * Only the role's own tools are advertised and callable, through the registered invoker.
 */

import {
  AUTHORIZATION_HEADER,
  BEARER_SCHEME,
  LOOPBACK_HOST,
  ROLE_SESSION_HEADER,
} from "./bridgeProtocol.ts"
import { MAX_MCP_LINE_BYTES, type McpToolDefinition } from "./contract.ts"
import type { RoleBridge } from "./roleContract.ts"
import {
  createRoleRegistry,
  type RoleEntry,
  type RoleRegistry,
  UNAUTHORIZED_MESSAGE,
} from "./roleRegistry.ts"

/** Path of the role endpoint's MCP route on the loopback bridge. */
const ROLE_MCP_PATH = "/mcp"
/** Port 0 asks the OS for a free port, so no fixed port can collide with another process. */
const EPHEMERAL_PORT = 0
/** Longest a connection may sit idle, in seconds (Bun's maximum), so a slow tool call is not cut off. */
const CONNECTION_IDLE_TIMEOUT_S = 255
/** Requests one role may have in flight at once; a further request is refused with 429 until one settles. */
const MAX_ROLE_REQUESTS_IN_FLIGHT = 8
/** Shape of the Authorization header: the Bearer scheme and one token with no spaces. */
const BEARER_PATTERN = new RegExp(`^${BEARER_SCHEME} (\\S+)$`, "u")

/** HTTP status codes the endpoint answers with. */
const ROLE_HTTP_STATUS = {
  ok: 200,
  accepted: 202,
  methodNotAllowed: 405,
  notFound: 404,
  payloadTooLarge: 413,
  tooManyRequests: 429,
  unauthorized: 401,
  forbidden: 403,
} as const

/** Refusal text of a request that has no session header matching its token's role. */
const SESSION_MISMATCH_MESSAGE = "session header does not match this connection key"
/** Refusal text of a request to any route other than the role MCP route. */
const NOT_FOUND_MESSAGE = "no such connection route"
/** Refusal text of a method other than POST on the MCP route. */
const METHOD_MESSAGE = "the role endpoint accepts POST only"
/** Refusal text of a request over the role's in-flight bound. */
const BUSY_MESSAGE = "too many requests from this role are in flight; retry once one settles"

/** A plain-text refusal with its status and any extra headers. */
function refusalResponse(
  status: number,
  message: string,
  headers: Record<string, string> = {},
): Response {
  return new Response(message, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", ...headers },
  })
}

/** The role entry the Authorization header's bearer token belongs to, or undefined. */
function authenticate(registry: RoleRegistry, header: string | null): RoleEntry | undefined {
  if (header === null) {
    return undefined
  }
  const match = BEARER_PATTERN.exec(header)
  if (match === null || match[1] === undefined) {
    return undefined
  }
  return registry.byToken(match[1])
}

/** Answers one authenticated, session-matched request on the role route through the role's own protocol. */
async function serveRole(entry: RoleEntry, request: Request): Promise<Response> {
  if (request.method !== "POST") {
    return refusalResponse(ROLE_HTTP_STATUS.methodNotAllowed, METHOD_MESSAGE, { allow: "POST" })
  }
  if (entry.inFlight >= MAX_ROLE_REQUESTS_IN_FLIGHT) {
    return refusalResponse(ROLE_HTTP_STATUS.tooManyRequests, BUSY_MESSAGE)
  }
  // The slot is reserved before the body is read, so concurrent requests cannot all pass the check.
  // The server's maxRequestBodySize refuses an over-cap body with 413 before this handler runs.
  entry.inFlight += 1
  try {
    const text = await request.text()
    const line = await entry.protocol.handle({ kind: "line", text })
    if (line === undefined) {
      return new Response(null, { status: ROLE_HTTP_STATUS.accepted })
    }
    return new Response(line, {
      status: ROLE_HTTP_STATUS.ok,
      headers: { "content-type": "application/json" },
    })
  } finally {
    entry.inFlight -= 1
  }
}

/**
 * Answers one HTTP request in the order: credential, session, route, method, the in-flight bound,
 * then the role's protocol. The body bound runs in the server before this handler (see serveRole).
 */
function handleRequest(registry: RoleRegistry, request: Request): Response | Promise<Response> {
  const entry = authenticate(registry, request.headers.get(AUTHORIZATION_HEADER))
  if (entry === undefined) {
    return refusalResponse(ROLE_HTTP_STATUS.unauthorized, UNAUTHORIZED_MESSAGE, {
      "www-authenticate": BEARER_SCHEME,
    })
  }
  if (request.headers.get(ROLE_SESSION_HEADER) !== entry.sessionId) {
    return refusalResponse(ROLE_HTTP_STATUS.forbidden, SESSION_MISMATCH_MESSAGE)
  }
  if (new URL(request.url).pathname !== ROLE_MCP_PATH) {
    return refusalResponse(ROLE_HTTP_STATUS.notFound, NOT_FOUND_MESSAGE)
  }
  return serveRole(entry, request)
}

/**
 * Starts the role endpoint on loopback with no role registered. The returned bridge registers and
 * unregisters roles and closes the listener; a closed bridge refuses every connection.
 */
function createRoleBridge(definitions: () => readonly McpToolDefinition[]): RoleBridge {
  const registry = createRoleRegistry(definitions)
  const server = Bun.serve({
    hostname: LOOPBACK_HOST,
    port: EPHEMERAL_PORT,
    idleTimeout: CONNECTION_IDLE_TIMEOUT_S,
    maxRequestBodySize: MAX_MCP_LINE_BYTES,
    fetch: (request) => handleRequest(registry, request),
  })
  return {
    url: `http://${LOOPBACK_HOST}:${server.port}${ROLE_MCP_PATH}`,
    register: (entry) => registry.add(entry),
    unregister: (sessionId) => {
      registry.remove(sessionId)
    },
    close: async () => {
      registry.clear()
      await server.stop(true)
    },
  }
}

export {
  BUSY_MESSAGE,
  createRoleBridge,
  MAX_ROLE_REQUESTS_IN_FLIGHT,
  METHOD_MESSAGE,
  NOT_FOUND_MESSAGE,
  ROLE_HTTP_STATUS,
  ROLE_MCP_PATH,
  SESSION_MISMATCH_MESSAGE,
}
