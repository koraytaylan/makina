import { expect, test } from "bun:test"
import { MAX_MCP_LINE_BYTES } from "../src/claude/contract.ts"
import { startRoleBridge } from "../src/claude/roleBridge.ts"
import type { RoleBridge } from "../src/claude/roleContract.ts"
import { fixtureTool, initializeRequest } from "./claudeMcpHarness.ts"
import { LABEL, recordingInvoker, textAnswer } from "./claudeRoleLifecycleFixtures.ts"
import { within } from "./timing.ts"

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

/** POSTs one body to the role bridge with an optional bearer token. */
function post(bridge: RoleBridge, token: string | undefined, body: string): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" }
  if (token !== undefined) {
    headers.authorization = `Bearer ${token}`
  }
  return fetch(bridge.url, { method: "POST", headers, body })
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
  const bridge = startRoleBridge(() => [fixtureTool(TASK_TOOL)])
  try {
    const recorder = recordingInvoker()
    const { token } = bridge.register({
      sessionId: "r1",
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
  const bridge = startRoleBridge(() => [fixtureTool(TASK_TOOL), fixtureTool(VERIFY_TOOL)])
  try {
    const recorder = recordingInvoker()
    const { token } = bridge.register({
      sessionId: "r2",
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
  const bridge = startRoleBridge(() => [fixtureTool(TASK_TOOL)])
  try {
    const recorder = recordingInvoker()
    const { token } = bridge.register({
      sessionId: "r3",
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
  const bridge = startRoleBridge(() => [fixtureTool(TASK_TOOL)])
  try {
    const { token } = bridge.register({
      sessionId: "r7",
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
  const bridge = startRoleBridge(() => [fixtureTool(TASK_TOOL)])
  try {
    const { token } = bridge.register({
      sessionId: "r4",
      tools: [TASK_TOOL],
      invoke: recordingInvoker().invoke,
    })
    expect(
      (await within(post(bridge, token, initializeRequest(INITIALIZE_ID)), LABEL)).status,
    ).toBe(OK_STATUS)
    bridge.unregister("r4")
    bridge.unregister("r4")
    const revoked = await within(post(bridge, token, initializeRequest(INITIALIZE_ID)), LABEL)
    expect(revoked.status).toBe(UNAUTHORIZED_STATUS)
  } finally {
    await within(bridge.close(), LABEL)
  }
})

test("registration refuses an uninstalled tool or a repeated session before any state changes", async () => {
  const bridge = startRoleBridge(() => [fixtureTool(TASK_TOOL)])
  try {
    const { invoke } = recordingInvoker()
    expect(() => bridge.register({ sessionId: "r5", tools: ["makina_plan"], invoke })).toThrow(
      "refused: tool makina_plan is not installed, so no role can call it",
    )
    const { token } = bridge.register({ sessionId: "r5", tools: [TASK_TOOL], invoke })
    expect(() => bridge.register({ sessionId: "r5", tools: [TASK_TOOL], invoke })).toThrow(
      "refused: role r5 is already registered on the role bridge",
    )
    expect(
      (await within(post(bridge, token, initializeRequest(INITIALIZE_ID)), LABEL)).status,
    ).toBe(OK_STATUS)
  } finally {
    await within(bridge.close(), LABEL)
  }
})

test("the role bridge refuses a non-POST method and an unknown path", async () => {
  const bridge = startRoleBridge(() => [fixtureTool(TASK_TOOL)])
  try {
    const { token } = bridge.register({
      sessionId: "r6",
      tools: [TASK_TOOL],
      invoke: recordingInvoker().invoke,
    })
    const get = await within(
      fetch(bridge.url, { headers: { authorization: `Bearer ${token}` } }),
      LABEL,
    )
    expect(get.status).toBe(METHOD_NOT_ALLOWED_STATUS)
    const other = await within(
      fetch(bridge.url.replace("/mcp", "/elsewhere"), {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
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
  const bridge = startRoleBridge(() => [fixtureTool(TASK_TOOL)])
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
