import { afterEach, expect, test } from "bun:test"
import { BEARER_SCHEME, ROLE_SESSION_HEADER } from "../src/claude/bridgeProtocol.ts"
import { MAX_MCP_LINE_BYTES, type McpToolCallResult } from "../src/claude/contract.ts"
import {
  MAX_ROLE_REQUESTS_IN_FLIGHT,
  ROLE_HTTP_STATUS,
  ROLE_MCP_PATH,
  SESSION_MISMATCH_MESSAGE,
} from "../src/claude/roleBridge.ts"
import type { RoleToolInvoker } from "../src/claude/roleContract.ts"
import { UNAUTHORIZED_MESSAGE } from "../src/claude/roleRegistry.ts"
import { findSequentially, forEachSequentially } from "../src/sequential.ts"
import { AWAIT_MS } from "./claudeBridgeHarness.ts"
import { POLL_ATTEMPTS, POLL_INTERVAL_MS } from "./claudeMcpHarness.ts"
import {
  type Call,
  closeBridges,
  initialize,
  LIST_BODY,
  openBridge,
  recordingRoleInvoker,
  roleHeaders,
  send,
  UNKNOWN_TOKEN,
} from "./claudeRoleBridgeHarness.ts"
import { pollUntil, within } from "./timing.ts"

/** Refusal text of a request to a route other than the role MCP route. */
const NOT_FOUND_MESSAGE = "no such bridge route"
/** Refusal text of a method other than POST on the role route. */
const METHOD_MESSAGE = "the role endpoint accepts POST only"
/** Refusal text of a request over the role's in-flight bound. */
const BUSY_MESSAGE = "too many requests from this role are in flight; retry once one settles"
/** Padding that makes a request body one byte over the line cap, so only the cap can refuse it. */
const OVER_CAP_PADDING = MAX_MCP_LINE_BYTES
/** A Bearer header with no token after the scheme, which the credential check refuses. */
const EMPTY_BEARER = `${BEARER_SCHEME} `

/** Body of a `task` tools/call request; the id tells the requests of one burst apart. */
/** Registers a role with one `task` tool, initializes it, and returns the headers of its raw requests. */
async function initializedRoleHeaders(
  bridge: ReturnType<typeof openBridge>,
  sessionId: string,
  invoke: RoleToolInvoker,
): Promise<Record<string, string>> {
  const { token } = bridge.register({ sessionId, tools: ["task"], invoke })
  await initialize(bridge, { sessionId, token })
  return roleHeaders(token, sessionId)
}

const toolCallBody = (id: number): string =>
  JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name: "task", arguments: {} },
  })

afterEach(closeBridges)

test("a missing, malformed or unknown bearer token is 401 with the Bearer challenge, and nothing runs", async () => {
  const bridge = openBridge()
  const sessionId = crypto.randomUUID()
  const calls: Call[] = []
  const { token } = bridge.register({
    sessionId,
    tools: ["task"],
    invoke: recordingRoleInvoker(calls),
  })
  const credentials = [
    undefined,
    `Basic ${token}`,
    EMPTY_BEARER,
    `${BEARER_SCHEME} ${token} extra`,
    `${BEARER_SCHEME} ${UNKNOWN_TOKEN}`,
  ]
  await forEachSequentially(credentials, async (authorization) => {
    const headers: Record<string, string> = { [ROLE_SESSION_HEADER]: sessionId }
    if (authorization !== undefined) {
      headers.authorization = authorization
    }
    const response = await send(bridge.url, { method: "POST", headers, body: LIST_BODY })
    expect(response.status).toBe(ROLE_HTTP_STATUS.unauthorized)
    expect(response.headers.get("www-authenticate")).toBe(BEARER_SCHEME)
    expect(await response.text()).toBe(UNAUTHORIZED_MESSAGE)
  })
  expect(calls).toEqual([])
})

test("a token the role no longer holds is 401, on any route or method", async () => {
  const bridge = openBridge()
  const sessionId = crypto.randomUUID()
  const { token } = bridge.register({
    sessionId,
    tools: ["task"],
    invoke: recordingRoleInvoker([]),
  })
  bridge.unregister(sessionId)
  const afterUnregister = await send(bridge.url, {
    method: "POST",
    headers: roleHeaders(token, sessionId),
    body: LIST_BODY,
  })
  expect(afterUnregister.status).toBe(ROLE_HTTP_STATUS.unauthorized)
  const otherRoute = await send(`${bridge.url}/elsewhere`, {
    method: "GET",
    headers: { authorization: `${BEARER_SCHEME} ${UNKNOWN_TOKEN}` },
  })
  expect(otherRoute.status).toBe(ROLE_HTTP_STATUS.unauthorized)
  expect(await otherRoute.text()).toBe(UNAUTHORIZED_MESSAGE)
})

test("a request without the session header is 403 and reaches no tool", async () => {
  const bridge = openBridge()
  const sessionId = crypto.randomUUID()
  const calls: Call[] = []
  const { token } = bridge.register({
    sessionId,
    tools: ["task"],
    invoke: recordingRoleInvoker(calls),
  })
  const response = await send(bridge.url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `${BEARER_SCHEME} ${token}` },
    body: LIST_BODY,
  })
  expect(response.status).toBe(ROLE_HTTP_STATUS.forbidden)
  expect(await response.text()).toBe(SESSION_MISMATCH_MESSAGE)
  expect(calls).toEqual([])
})

test("a token presented with another live role's session id is 403, and neither role runs", async () => {
  const bridge = openBridge()
  const ownSession = crypto.randomUUID()
  const otherSession = crypto.randomUUID()
  const ownCalls: Call[] = []
  const otherCalls: Call[] = []
  const own = bridge.register({
    sessionId: ownSession,
    tools: ["task"],
    invoke: recordingRoleInvoker(ownCalls),
  })
  bridge.register({
    sessionId: otherSession,
    tools: ["task"],
    invoke: recordingRoleInvoker(otherCalls),
  })
  const response = await send(bridge.url, {
    method: "POST",
    headers: roleHeaders(own.token, otherSession),
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "task", arguments: {} },
    }),
  })
  expect(response.status).toBe(ROLE_HTTP_STATUS.forbidden)
  expect(await response.text()).toBe(SESSION_MISMATCH_MESSAGE)
  expect(ownCalls).toEqual([])
  expect(otherCalls).toEqual([])
})

test("a valid credential on another route is 404, and so is the route with a trailing slash", async () => {
  const bridge = openBridge()
  const sessionId = crypto.randomUUID()
  const { token } = bridge.register({
    sessionId,
    tools: ["task"],
    invoke: recordingRoleInvoker([]),
  })
  const paths = ["/elsewhere", `${ROLE_MCP_PATH}/`]
  await forEachSequentially(paths, async (path) => {
    const response = await send(new URL(path, bridge.url).href, {
      method: "POST",
      headers: roleHeaders(token, sessionId),
      body: LIST_BODY,
    })
    expect(response.status).toBe(ROLE_HTTP_STATUS.notFound)
    expect(await response.text()).toBe(NOT_FOUND_MESSAGE)
  })
})

test("a GET on the role route is 405 and names the one allowed method", async () => {
  const bridge = openBridge()
  const sessionId = crypto.randomUUID()
  const { token } = bridge.register({
    sessionId,
    tools: ["task"],
    invoke: recordingRoleInvoker([]),
  })
  const response = await send(bridge.url, {
    method: "GET",
    headers: roleHeaders(token, sessionId),
  })
  expect(response.status).toBe(ROLE_HTTP_STATUS.methodNotAllowed)
  expect(response.headers.get("allow")).toBe("POST")
  expect(await response.text()).toBe(METHOD_MESSAGE)
})

test("a body over the line cap is refused before any tool runs", async () => {
  const bridge = openBridge()
  const sessionId = crypto.randomUUID()
  const calls: Call[] = []
  const { token } = bridge.register({
    sessionId,
    tools: ["task"],
    invoke: recordingRoleInvoker(calls),
  })
  const oversized = JSON.stringify({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/list",
    pad: "x".repeat(OVER_CAP_PADDING),
  })
  const response = await send(bridge.url, {
    method: "POST",
    headers: roleHeaders(token, sessionId),
    body: oversized,
  })
  expect(response.status).toBe(ROLE_HTTP_STATUS.payloadTooLarge)
  expect(calls).toEqual([])
})

test("requests past the role's in-flight bound are 429 until one settles, and the held ones still answer", async () => {
  const bridge = openBridge()
  const sessionId = crypto.randomUUID()
  const started: string[] = []
  const releases: (() => void)[] = []
  const invoke: RoleToolInvoker = (name) => {
    started.push(name)
    return new Promise<McpToolCallResult>((resolve) => {
      releases.push(() =>
        resolve({ content: [{ type: "text", text: "released" }], isError: false }),
      )
    })
  }
  const headers = await initializedRoleHeaders(bridge, sessionId, invoke)
  const held: Promise<Response>[] = []
  try {
    for (let id = 1; id <= MAX_ROLE_REQUESTS_IN_FLIGHT; id += 1) {
      held.push(send(bridge.url, { method: "POST", headers, body: toolCallBody(id) }))
    }
    const allStarted = await pollUntil(() => started.length === MAX_ROLE_REQUESTS_IN_FLIGHT, {
      attempts: POLL_ATTEMPTS,
      intervalMs: POLL_INTERVAL_MS,
    })
    expect(allStarted).toBe(true)
    const refused = await send(bridge.url, { method: "POST", headers, body: toolCallBody(0) })
    expect(refused.status).toBe(ROLE_HTTP_STATUS.tooManyRequests)
    expect(await refused.text()).toBe(BUSY_MESSAGE)
    expect(started).toHaveLength(MAX_ROLE_REQUESTS_IN_FLIGHT)
  } finally {
    for (const release of releases) {
      release()
    }
  }
  const answers = await within(Promise.all(held), "held calls", AWAIT_MS)
  expect(answers.map((answer) => answer.status)).toEqual(
    Array.from({ length: MAX_ROLE_REQUESTS_IN_FLIGHT }, () => ROLE_HTTP_STATUS.ok),
  )
})

test("requests whose bodies are still arriving count against the role's in-flight bound", async () => {
  const bridge = openBridge()
  const sessionId = crypto.randomUUID()
  const headers = await initializedRoleHeaders(bridge, sessionId, recordingRoleInvoker([]))
  const encoder = new TextEncoder()
  const controllers: ReadableStreamDefaultController<Uint8Array>[] = []
  const held: Promise<Response>[] = []
  try {
    // Each body stays open, so every request is still reading its body when the next one arrives.
    for (let id = 1; id <= MAX_ROLE_REQUESTS_IN_FLIGHT; id += 1) {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controllers.push(controller)
          controller.enqueue(encoder.encode(toolCallBody(id)))
        },
      })
      held.push(fetch(bridge.url, { method: "POST", headers, body, duplex: "half" } as RequestInit))
    }
    const refused = await findSequentially(Array.from({ length: POLL_ATTEMPTS }), async () => {
      const probe = await send(bridge.url, { method: "POST", headers, body: toolCallBody(0) })
      await probe.text()
      return probe.status === ROLE_HTTP_STATUS.tooManyRequests || undefined
    })
    expect(refused).toBe(true)
  } finally {
    for (const controller of controllers) {
      controller.close()
    }
  }
  await within(Promise.all(held), "held bodies", AWAIT_MS)
})
