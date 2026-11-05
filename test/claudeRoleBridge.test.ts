import { afterEach, expect, test } from "bun:test"
import { BRIDGE_FACTS_TOOL, BRIDGE_POLL_TOOL } from "../src/claude/bridgeProtocol.ts"
import type { McpToolCallResult } from "../src/claude/contract.ts"
import { JSON_RPC_ERRORS } from "../src/claude/mcpMessages.ts"
import { MCP_PROTOCOL_VERSIONS } from "../src/claude/mcpProtocol.ts"
import { ROLE_HTTP_STATUS } from "../src/claude/roleBridge.ts"
import type { RoleToolInvoker } from "../src/claude/roleContract.ts"
import { mapSequentially } from "../src/sequential.ts"
import { AWAIT_MS } from "./claudeBridgeQueueHarness.ts"
import { POLL_ATTEMPTS, POLL_INTERVAL_MS } from "./claudeMcpHarness.ts"
import {
  advertisedNames,
  answerOf,
  type Call,
  callTool,
  closeBridges,
  initialize,
  OLDER_REVISION,
  openBridge,
  recordingRoleInvoker,
  rpc,
  UNKNOWN_REVISION,
} from "./claudeRoleBridgeHarness.ts"
import { pollUntil, within } from "./timing.ts"

afterEach(closeBridges)

test("tools/list advertises only the role's own tools, in installed order", async () => {
  const bridge = openBridge()
  const verifierSession = crypto.randomUUID()
  const reporterSession = crypto.randomUUID()
  const verifier = {
    sessionId: verifierSession,
    ...bridge.register({
      sessionId: verifierSession,
      tools: ["verify", "task"],
      invoke: recordingRoleInvoker([]),
    }),
  }
  const reporter = {
    sessionId: reporterSession,
    ...bridge.register({
      sessionId: reporterSession,
      tools: ["status"],
      invoke: recordingRoleInvoker([]),
    }),
  }
  expect(await advertisedNames(bridge, verifier)).toEqual(["task", "verify"])
  expect(await advertisedNames(bridge, reporter)).toEqual(["status"])
})

test("tools/call runs the named tool with its arguments and a live signal", async () => {
  const bridge = openBridge()
  const sessionId = crypto.randomUUID()
  const calls: Call[] = []
  const role = {
    sessionId,
    ...bridge.register({ sessionId, tools: ["task"], invoke: recordingRoleInvoker(calls) }),
  }
  const answer = await callTool(bridge, role, "task", { goal: "ship" })
  expect(answer.result).toEqual({ content: [{ type: "text", text: "done" }], isError: false })
  expect(calls.map((call) => [call.name, call.args])).toEqual([["task", { goal: "ship" }]])
  expect(calls[0]?.signal.aborted).toBe(false)
})

test("a tool the role was not registered for is refused and never reaches the invoker", async () => {
  const bridge = openBridge()
  const sessionId = crypto.randomUUID()
  const calls: Call[] = []
  const role = {
    sessionId,
    ...bridge.register({ sessionId, tools: ["task"], invoke: recordingRoleInvoker(calls) }),
  }
  const refused = ["status", BRIDGE_POLL_TOOL, BRIDGE_FACTS_TOOL]
  const answers = await mapSequentially(refused, (name) => callTool(bridge, role, name, {}))
  expect(answers.map((answer) => answer.error)).toEqual(
    refused.map((name) => ({
      code: JSON_RPC_ERRORS.invalidParams,
      message: `unknown tool: ${name}`,
    })),
  )
  expect(calls).toEqual([])
})

test("a role's calls reach only its own invoker", async () => {
  const bridge = openBridge()
  const ownSession = crypto.randomUUID()
  const otherSession = crypto.randomUUID()
  const ownCalls: Call[] = []
  const otherCalls: Call[] = []
  const own = {
    sessionId: ownSession,
    ...bridge.register({
      sessionId: ownSession,
      tools: ["verify"],
      invoke: recordingRoleInvoker(ownCalls),
    }),
  }
  bridge.register({
    sessionId: otherSession,
    tools: ["task"],
    invoke: recordingRoleInvoker(otherCalls),
  })
  const answer = await callTool(bridge, own, "task", {})
  expect(answer.error?.code).toBe(JSON_RPC_ERRORS.invalidParams)
  expect(ownCalls).toEqual([])
  expect(otherCalls).toEqual([])
})

test("initialize negotiates the client's revision, or the newest one the server speaks", async () => {
  const bridge = openBridge()
  const sessionId = crypto.randomUUID()
  const role = {
    sessionId,
    ...bridge.register({ sessionId, tools: [], invoke: recordingRoleInvoker([]) }),
  }
  expect((await initialize(bridge, role, OLDER_REVISION)).result).toMatchObject({
    protocolVersion: OLDER_REVISION,
  })
  expect((await initialize(bridge, role, UNKNOWN_REVISION)).result).toMatchObject({
    protocolVersion: MCP_PROTOCOL_VERSIONS[0],
  })
})

test("a notification is answered with 202 and an empty body", async () => {
  const bridge = openBridge()
  const sessionId = crypto.randomUUID()
  const role = {
    sessionId,
    ...bridge.register({ sessionId, tools: [], invoke: recordingRoleInvoker([]) }),
  }
  await initialize(bridge, role)
  const response = await within(
    rpc(bridge, role, { method: "notifications/initialized" }),
    "notification",
    AWAIT_MS,
  )
  expect(response.status).toBe(ROLE_HTTP_STATUS.accepted)
  expect(await response.text()).toBe("")
})

test("unregistering a role aborts the call it has in flight", async () => {
  const bridge = openBridge()
  const sessionId = crypto.randomUUID()
  const started: AbortSignal[] = []
  const invoke: RoleToolInvoker = (_name, _args, signal) => {
    started.push(signal)
    return new Promise<McpToolCallResult>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("call stopped")), { once: true })
    })
  }
  const { token } = bridge.register({ sessionId, tools: ["task"], invoke })
  const role = { sessionId, token }
  await initialize(bridge, role)
  const pending = answerOf(
    rpc(bridge, role, { id: 3, method: "tools/call", params: { name: "task", arguments: {} } }),
  )
  const invoked = await pollUntil(() => started.length === 1, {
    attempts: POLL_ATTEMPTS,
    intervalMs: POLL_INTERVAL_MS,
  })
  expect(invoked).toBe(true)
  bridge.unregister(sessionId)
  expect(started[0]?.aborted).toBe(true)
  const answer = await pending
  expect(answer.result).toEqual({
    content: [{ type: "text", text: "call stopped" }],
    isError: true,
  })
})
