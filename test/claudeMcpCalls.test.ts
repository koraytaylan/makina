import { expect, test } from "bun:test"
import { JSON_RPC_ERRORS } from "../src/claude/mcpMessages.ts"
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

test("tools/call returns an isError result for an unknown tool without calling anything", async () => {
  const h = harness()
  await initialize(h)
  expect(
    await h.send('{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"makina_plan"}}'),
  ).toEqual({
    jsonrpc: "2.0",
    id: 7,
    result: { content: [{ type: "text", text: "unknown tool: makina_plan" }], isError: true },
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

test("the caller's abort signal is passed through to the tool", async () => {
  let received: AbortSignal | undefined
  const h = harness({
    callTool: (_name, _input, callSignal) => {
      received = callSignal
      return Promise.resolve({ content: "ok" })
    },
  })
  await initialize(h)
  const callerSignal = signal()
  await h.protocol.handle(
    {
      kind: "line",
      text: '{"jsonrpc":"2.0","id":12,"method":"tools/call","params":{"name":"echo"}}',
    },
    callerSignal,
  )
  expect(received).toBe(callerSignal)
})
