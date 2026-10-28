import { expect, test } from "bun:test"
import { callCoreTool } from "../src/claude/lifecycle.ts"
import { JSON_RPC_ERRORS } from "../src/claude/mcpMessages.ts"
import type { MakinaTool } from "../src/plugin.ts"
import { harness, initialize, signal } from "./claudeMcpHarness.ts"

test("tools/call runs a known tool with its object arguments and returns MCP text content", async () => {
  const h = harness()
  await initialize(h)
  expect(
    await h.send(
      '{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"echo","arguments":{"plan":"p"}}}',
    ),
  ).toEqual({
    jsonrpc: "2.0",
    id: 6,
    result: {
      content: [{ type: "text", text: JSON.stringify({ name: "echo", input: { plan: "p" } }) }],
      isError: false,
    },
  })
  expect(h.calls).toEqual([{ name: "echo", input: { plan: "p" } }])
})

test("tools/call treats absent arguments as an empty object", async () => {
  const h = harness()
  await initialize(h)
  await h.send('{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"echo"}}')
  expect(h.calls).toEqual([{ name: "echo", input: {} }])
})

test("tools/call refuses an unknown tool as invalid params, without calling anything", async () => {
  const h = harness()
  await initialize(h)
  expect(
    await h.send('{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"makina_plan"}}'),
  ).toEqual({
    jsonrpc: "2.0",
    id: 7,
    error: { code: JSON_RPC_ERRORS.invalidParams, message: "unknown tool: makina_plan" },
  })
  expect(h.calls).toEqual([])
})

test("tools/call returns an isError result for non-object arguments without calling the tool", async () => {
  const h = harness()
  await initialize(h)
  const replies = await Promise.all(
    ["[1]", '"text"', "7", "null", "true"].map((args) =>
      h.send(
        `{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"echo","arguments":${args}}}`,
      ),
    ),
  )
  for (const reply of replies as Array<{
    result: { isError: boolean; content: Array<{ text: string }> }
  }>) {
    expect(reply.result.isError).toBe(true)
    expect(reply.result.content[0]?.text).toBe("tool arguments must be a JSON object")
  }
  expect(h.calls).toEqual([])
})

test("tools/call without a string name is refused as invalid params", async () => {
  const h = harness()
  await initialize(h)
  const replies = await Promise.all(
    ["{}", '{"name":3}', "[]", "null"].map((params) =>
      h.send(`{"jsonrpc":"2.0","id":9,"method":"tools/call","params":${params}}`),
    ),
  )
  for (const reply of replies as Array<{ error: { code: number } }>) {
    expect(reply.error.code).toBe(JSON_RPC_ERRORS.invalidParams)
  }
  expect(h.calls).toEqual([])
})

test("a thrown tool error becomes an isError result instead of a JSON-RPC error", async () => {
  const h = harness({ callTool: () => Promise.reject(new Error("gate refused")) })
  await initialize(h)
  expect(
    await h.send('{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"echo"}}'),
  ).toEqual({
    jsonrpc: "2.0",
    id: 10,
    result: { content: [{ type: "text", text: "gate refused" }], isError: true },
  })
})

test("a non-Error rejection becomes an isError result carrying its text", async () => {
  const h = harness({ callTool: () => Promise.reject("plain text") })
  await initialize(h)
  const reply = (await h.send(
    '{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"echo"}}',
  )) as { result: { isError: boolean; content: Array<{ text: string }> } }
  expect(reply.result.isError).toBe(true)
  expect(reply.result.content[0]?.text).toBe("plain text")
})

test("a core tool call receives the router's abort signal and its session id", async () => {
  let received: { signal: AbortSignal; session: string } | undefined
  const tool: MakinaTool = {
    name: "plan",
    description: "plan tool",
    input: { type: "object", properties: {} },
    execute: (_args, execution) => {
      received = { signal: execution.signal, session: execution.sessionID }
      return Promise.resolve({ content: "ok" })
    },
  }
  const callerSignal = signal()
  const result = await callCoreTool(
    { tools: () => [tool], sessionId: "session-1", signal: callerSignal },
    "plan",
    {},
  )
  expect(received).toEqual({ signal: callerSignal, session: "session-1" })
  expect(result).toEqual({ content: [{ type: "text", text: "ok" }], isError: false })
})

test("a core tool answer whose framed ok is false is an isError result", async () => {
  const tool: MakinaTool = {
    name: "plan",
    description: "plan tool",
    input: { type: "object", properties: {} },
    execute: () =>
      Promise.resolve({ content: JSON.stringify({ ok: false, error: "no objective" }) }),
  }
  const result = await callCoreTool(
    { tools: () => [tool], sessionId: "session-1", signal: signal() },
    "plan",
    {},
  )
  expect(result.isError).toBe(true)
})
