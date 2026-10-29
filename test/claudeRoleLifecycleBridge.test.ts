import { expect, test } from "bun:test"
import { ROLE_SESSION_HEADER } from "../src/claude/bridgeProtocol.ts"
import { MAX_MCP_LINE_BYTES } from "../src/claude/contract.ts"
import { createRoleBridge } from "../src/claude/roleBridge.ts"
import type { RoleBridge, RoleToolInvoker } from "../src/claude/roleContract.ts"
import { fixtureTool, initializeRequest } from "./claudeMcpHarness.ts"
import { LABEL, recordingInvoker, textAnswer } from "./claudeRoleLifecycleFixtures.ts"
import { within } from "./timing.ts"

const ROLE_IDS: Record<string, string> = Object.fromEntries(
  ["r1", "r2", "r3", "r4", "r5", "r6", "r7"].map((name) => [name, crypto.randomUUID()]),
)

/** HTTP statuses the role bridge answers with. */
const OK_STATUS = 200
const ACCEPTED_STATUS = 202
const UNAUTHORIZED_STATUS = 401
const NOT_FOUND_STATUS = 404
const METHOD_NOT_ALLOWED_STATUS = 405
const TOO_LARGE_STATUS = 413

/** Request ids of the JSON-RPC messages a test sends. */
const INITIALIZE_ID = 1
const LIST_ID = 2
const REFUSED_CALL_ID = 3
const CALL_ID = 4

/** The tool names the bridge's installed definitions carry. */
const TASK_TOOL = "makina_task"
const VERIFY_TOOL = "makina_verify"

/** The session each registered bearer token belongs to, so requests carry the header the bridge checks. */
const SESSION_OF_TOKEN = new Map<string, string>()

/** Registers one role and remembers its session for the requests that present its token. */
function registerRole(
  bridge: RoleBridge,
  entry: { sessionId: string; tools: readonly string[]; invoke: RoleToolInvoker },
): { token: string } {
  const registration = bridge.register(entry)
  SESSION_OF_TOKEN.set(registration.token, entry.sessionId)
  return registration
}

/** The request headers a role presents: its bearer token and the session id that token belongs to. */
function roleHeaders(token: string | undefined): Record<string, string> {
  const headers: Record<string, string> = { "content-type": "application/json" }
  if (token !== undefined) {
    headers.authorization = `Bearer ${token}`
    const sessionId = SESSION_OF_TOKEN.get(token)
    if (sessionId !== undefined) headers[ROLE_SESSION_HEADER] = sessionId
  }
  return headers
}

/** POSTs one body to the role bridge with an optional bearer token. */
function post(bridge: RoleBridge, token: string | undefined, body: string): Promise<Response> {
  return fetch(bridge.url, { method: "POST", headers: roleHeaders(token), body })
}

/** The JSON-RPC message of a reply body. */
async function replyOf(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>
}

/** A JSON-RPC tools/call request for `name` with `args`. */
function callRequest(id: number, name: string, args: Record<string, unknown>): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  })
}

test("the role bridge refuses a request without a registered bearer token and invokes nothing", async () => {
  const bridge = createRoleBridge(() => [fixtureTool(TASK_TOOL)])
  try {
    const recorder = recordingInvoker()
    const { token } = registerRole(bridge, {
      sessionId: ROLE_IDS.r1,
      tools: [TASK_TOOL],
      invoke: recorder.invoke,
    })
    const missing = await within(post(bridge, undefined, initializeRequest(INITIALIZE_ID)), LABEL)
    expect(missing.status).toBe(UNAUTHORIZED_STATUS)
    const wrong = await within(post(bridge, `${token}x`, initializeRequest(INITIALIZE_ID)), LABEL)
    expect(wrong.status).toBe(UNAUTHORIZED_STATUS)
    expect(recorder.calls).toEqual([])
  } finally {
    await within(bridge.close(), LABEL)
  }
})

test("the role bridge lists and calls only the tools its role registered", async () => {
  const bridge = createRoleBridge(() => [fixtureTool(TASK_TOOL), fixtureTool(VERIFY_TOOL)])
  try {
    const recorder = recordingInvoker()
    const { token } = registerRole(bridge, {
      sessionId: ROLE_IDS.r2,
      tools: [TASK_TOOL],
      invoke: recorder.invoke,
    })
    const send = (body: string) => within(post(bridge, token, body), LABEL)
    expect((await send(initializeRequest(INITIALIZE_ID))).status).toBe(OK_STATUS)
    const listed = await replyOf(
      await send(JSON.stringify({ jsonrpc: "2.0", id: LIST_ID, method: "tools/list" })),
    )
    const { tools } = listed.result as { tools: { name: string }[] }
    expect(tools.map((tool) => tool.name)).toEqual([TASK_TOOL])
    const refused = await replyOf(await send(callRequest(REFUSED_CALL_ID, VERIFY_TOOL, {})))
    expect(refused.error).toBeDefined()
    expect(recorder.calls).toEqual([])
    const called = await replyOf(await send(callRequest(CALL_ID, TASK_TOOL, { step: 1 })))
    expect(called.result).toEqual(textAnswer(`ran ${TASK_TOOL}`))
    expect(recorder.calls).toEqual([{ name: TASK_TOOL, args: { step: 1 } }])
  } finally {
    await within(bridge.close(), LABEL)
  }
})

test("a request body past the line cap is refused before any tool runs", async () => {
  const bridge = createRoleBridge(() => [fixtureTool(TASK_TOOL)])
  try {
    const recorder = recordingInvoker()
    const { token } = registerRole(bridge, {
      sessionId: ROLE_IDS.r3,
      tools: [TASK_TOOL],
      invoke: recorder.invoke,
    })
    const oversize = await within(post(bridge, token, "x".repeat(MAX_MCP_LINE_BYTES + 1)), LABEL)
    expect(oversize.status).toBe(TOO_LARGE_STATUS)
    expect(recorder.calls).toEqual([])
  } finally {
    await within(bridge.close(), LABEL)
  }
})

test("a notification is accepted without a reply body", async () => {
  const bridge = createRoleBridge(() => [fixtureTool(TASK_TOOL)])
  try {
    const { token } = registerRole(bridge, {
      sessionId: ROLE_IDS.r7,
      tools: [TASK_TOOL],
      invoke: recordingInvoker().invoke,
    })
    await within(post(bridge, token, initializeRequest(INITIALIZE_ID)), LABEL)
    const notified = await within(
      post(bridge, token, JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })),
      LABEL,
    )
    expect(notified.status).toBe(ACCEPTED_STATUS)
  } finally {
    await within(bridge.close(), LABEL)
  }
})

test("unregistering a role revokes its bearer token", async () => {
  const bridge = createRoleBridge(() => [fixtureTool(TASK_TOOL)])
  try {
    const { token } = registerRole(bridge, {
      sessionId: ROLE_IDS.r4,
      tools: [TASK_TOOL],
      invoke: recordingInvoker().invoke,
    })
    expect(
      (await within(post(bridge, token, initializeRequest(INITIALIZE_ID)), LABEL)).status,
    ).toBe(OK_STATUS)
    bridge.unregister(ROLE_IDS.r4)
    bridge.unregister(ROLE_IDS.r4)
    const revoked = await within(post(bridge, token, initializeRequest(INITIALIZE_ID)), LABEL)
    expect(revoked.status).toBe(UNAUTHORIZED_STATUS)
  } finally {
    await within(bridge.close(), LABEL)
  }
})

test("registration refuses an uninstalled tool or a repeated session before any state changes", async () => {
  const bridge = createRoleBridge(() => [fixtureTool(TASK_TOOL)])
  try {
    const { invoke } = recordingInvoker()
    expect(() =>
      registerRole(bridge, { sessionId: ROLE_IDS.r5, tools: ["makina_plan"], invoke }),
    ).toThrow("role tool makina_plan is not an installed tool")
    const { token } = registerRole(bridge, { sessionId: ROLE_IDS.r5, tools: [TASK_TOOL], invoke })
    expect(() =>
      registerRole(bridge, { sessionId: ROLE_IDS.r5, tools: [TASK_TOOL], invoke }),
    ).toThrow(`role session ${ROLE_IDS.r5} is already registered`)
    expect(
      (await within(post(bridge, token, initializeRequest(INITIALIZE_ID)), LABEL)).status,
    ).toBe(OK_STATUS)
  } finally {
    await within(bridge.close(), LABEL)
  }
})

test("the role bridge refuses a non-POST method and an unknown path", async () => {
  const bridge = createRoleBridge(() => [fixtureTool(TASK_TOOL)])
  try {
    const { token } = registerRole(bridge, {
      sessionId: ROLE_IDS.r6,
      tools: [TASK_TOOL],
      invoke: recordingInvoker().invoke,
    })
    const get = await within(fetch(bridge.url, { headers: roleHeaders(token) }), LABEL)
    expect(get.status).toBe(METHOD_NOT_ALLOWED_STATUS)
    const other = await within(
      fetch(bridge.url.replace("/mcp", "/elsewhere"), {
        method: "POST",
        headers: roleHeaders(token),
        body: initializeRequest(INITIALIZE_ID),
      }),
      LABEL,
    )
    expect(other.status).toBe(NOT_FOUND_STATUS)
  } finally {
    await within(bridge.close(), LABEL)
  }
})

test("closing the role bridge stops its listener and is idempotent", async () => {
  const bridge = createRoleBridge(() => [fixtureTool(TASK_TOOL)])
  const { url } = bridge
  await within(bridge.close(), LABEL)
  await within(bridge.close(), LABEL)
  const reached = await within(
    fetch(url, { method: "POST", body: "{}" }).then(
      () => true,
      () => false,
    ),
    LABEL,
  )
  expect(reached).toBe(false)
})
