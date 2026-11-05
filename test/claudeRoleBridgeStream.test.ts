/** A slow role tool call: the bridge's keep-alive event stream, and when a reply stays plain JSON. */
import { afterEach, expect, test } from "bun:test"
import type { McpToolCallResult } from "../src/claude/contract.ts"
import { EVENT_STREAM_TYPE, ROLE_HTTP_STATUS } from "../src/claude/roleBridge.ts"
import type { RoleToolInvoker } from "../src/claude/roleContract.ts"
import {
  closeBridges,
  initialize,
  openBridge,
  recordingRoleInvoker,
  rpc,
} from "./claudeRoleBridgeHarness.ts"

afterEach(closeBridges)

/** Reply pacing that streams a call past a few milliseconds, with frequent keep-alives. */
const FAST_PACING = { streamAfterMs: 5, keepAliveMs: 5 } as const
/** How long the slow tool takes: several keep-alive periods. */
const SLOW_CALL_MS = 40
/** The tool call one test sends. */
const TOOL_CALL = { id: 3, method: "tools/call", params: { name: "task", arguments: {} } }
/** What an MCP client over HTTP accepts. */
const ACCEPTS_STREAM = { accept: `application/json, ${EVENT_STREAM_TYPE}` }

/** An invoker that answers `done` after SLOW_CALL_MS. */
const slowInvoker: RoleToolInvoker = async () => {
  await Bun.sleep(SLOW_CALL_MS)
  const result: McpToolCallResult = { content: [{ type: "text", text: "done" }], isError: false }
  return result
}

/** A registered, initialized role on a bridge with fast pacing, invoking `invoke`. */
async function fastRole(invoke: RoleToolInvoker) {
  const bridge = openBridge(FAST_PACING)
  const sessionId = crypto.randomUUID()
  const role = { sessionId, ...bridge.register({ sessionId, tools: ["task"], invoke }) }
  await initialize(bridge, role)
  return { bridge, role }
}

test("a slow call sends keep-alives on an event stream, then its answer as one message", async () => {
  const { bridge, role } = await fastRole(slowInvoker)
  const response = await rpc(bridge, role, TOOL_CALL, ACCEPTS_STREAM)
  expect(response.status).toBe(ROLE_HTTP_STATUS.ok)
  expect(response.headers.get("content-type")).toBe(EVENT_STREAM_TYPE)
  const text = await response.text()
  expect(text).toStartWith(": working\n\n")
  const [message] = text.split("\n\n").filter((event) => event.startsWith("event: message"))
  const answer = JSON.parse(message?.split("data: ")[1] ?? "null")
  expect(answer.id).toBe(TOOL_CALL.id)
  expect(answer.result.content).toEqual([{ type: "text", text: "done" }])
})

test("a quick call stays plain JSON, and a client that accepts no stream gets JSON however slow the call", async () => {
  const quick = await fastRole(recordingRoleInvoker([]))
  const listed = await rpc(
    quick.bridge,
    quick.role,
    { id: 2, method: "tools/list" },
    {
      accept: ACCEPTS_STREAM.accept,
    },
  )
  expect(listed.headers.get("content-type")).toBe("application/json")
  const slow = await fastRole(slowInvoker)
  const response = await rpc(slow.bridge, slow.role, TOOL_CALL)
  expect(response.headers.get("content-type")).toBe("application/json")
  expect(((await response.json()) as { id: number }).id).toBe(TOOL_CALL.id)
})

test("a streamed call holds the role's in-flight slot until it settles, even when the client leaves", async () => {
  const { bridge, role } = await fastRole(slowInvoker)
  const response = await rpc(bridge, role, TOOL_CALL, ACCEPTS_STREAM)
  await response.body?.cancel()
  await Bun.sleep(SLOW_CALL_MS * 2)
  const after = await rpc(bridge, role, { id: 4, method: "tools/list" })
  expect(after.status).toBe(ROLE_HTTP_STATUS.ok)
})
