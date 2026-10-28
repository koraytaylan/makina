import { expect, test } from "bun:test"
import { JSON_RPC_ERRORS } from "../src/claude/mcpMessages.ts"
import { MCP_PROTOCOL_VERSIONS } from "../src/claude/mcpProtocol.ts"
import { fixtureTool, harness, initialize, SERVER_INFO } from "./claudeMcpHarness.ts"

test("ping is answered before initialize with an empty result", async () => {
  const h = harness()
  expect(await h.send('{"jsonrpc":"2.0","id":"p","method":"ping"}')).toEqual({
    jsonrpc: "2.0",
    id: "p",
    result: {},
  })
})

test("initialize echoes a supported protocol revision and advertises tools only", async () => {
  const h = harness()
  const reply = await h.send(
    '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{}}}',
  )
  expect(reply).toEqual({
    jsonrpc: "2.0",
    id: 1,
    result: {
      protocolVersion: "2024-11-05",
      capabilities: { tools: { listChanged: false } },
      serverInfo: SERVER_INFO,
    },
  })
})

test("initialize answers an unknown client revision with the newest revision the server speaks", async () => {
  const h = harness()
  const reply = (await h.send(
    '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"1999-01-01"}}',
  )) as { result: { protocolVersion: string } }
  expect(reply.result.protocolVersion).toBe(MCP_PROTOCOL_VERSIONS[0])
})

test("initialize without a string protocolVersion is refused as invalid params", async () => {
  const h = harness()
  const reply = (await h.send('{"jsonrpc":"2.0","id":2,"method":"initialize","params":{}}')) as {
    id: number
    error: { code: number }
  }
  expect(reply.id).toBe(2)
  expect(reply.error.code).toBe(JSON_RPC_ERRORS.invalidParams)
})

test("notifications, including notifications/initialized, get no reply", async () => {
  const h = harness()
  await initialize(h)
  expect(await h.send('{"jsonrpc":"2.0","method":"notifications/initialized"}')).toBeUndefined()
  expect(
    await h.send('{"jsonrpc":"2.0","method":"notifications/cancelled","params":{}}'),
  ).toBeUndefined()
  expect(await h.send('{"jsonrpc":"2.0","method":"notifications/unknown"}')).toBeUndefined()
})

test("an unknown request gets method-not-found and keeps its id", async () => {
  const h = harness()
  await initialize(h)
  expect(await h.send('{"jsonrpc":"2.0","id":"m","method":"resources/list"}')).toEqual({
    jsonrpc: "2.0",
    id: "m",
    error: { code: JSON_RPC_ERRORS.methodNotFound, message: "method not found: resources/list" },
  })
})

test("tools/list and tools/call are refused before initialize and never reach the core", async () => {
  const h = harness()
  const list = (await h.send('{"jsonrpc":"2.0","id":1,"method":"tools/list"}')) as {
    error: { code: number }
  }
  const call = (await h.send(
    '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"echo"}}',
  )) as {
    error: { code: number }
  }
  expect(list.error.code).toBe(JSON_RPC_ERRORS.invalidRequest)
  expect(call.error.code).toBe(JSON_RPC_ERRORS.invalidRequest)
  expect(h.calls).toEqual([])
})

test("unparseable text gets a parse error carrying a null id", async () => {
  const h = harness()
  expect(await h.send("{not json")).toEqual({
    jsonrpc: "2.0",
    id: null,
    error: { code: JSON_RPC_ERRORS.parse, message: "message is not valid JSON" },
  })
})

test("a batch array and any non-object message are refused as invalid requests", async () => {
  const h = harness()
  const replies = await Promise.all(
    ["[]", '[{"jsonrpc":"2.0","id":1,"method":"ping"}]', "42", "null"].map((text) => h.send(text)),
  )
  for (const reply of replies) {
    expect(reply).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: {
        code: JSON_RPC_ERRORS.invalidRequest,
        message: "message must be a JSON object; batches are refused",
      },
    })
  }
})

test("a wrong jsonrpc version is refused as an invalid request", async () => {
  const h = harness()
  expect(await h.send('{"jsonrpc":"1.0","id":1,"method":"ping"}')).toEqual({
    jsonrpc: "2.0",
    id: null,
    error: { code: JSON_RPC_ERRORS.invalidRequest, message: 'jsonrpc must be "2.0"' },
  })
})

test("an id that is neither a string, a number nor null is refused as an invalid request", async () => {
  const h = harness()
  const reply = (await h.send('{"jsonrpc":"2.0","id":{"x":1},"method":"ping"}')) as {
    id: null
    error: { code: number }
  }
  expect(reply.id).toBeNull()
  expect(reply.error.code).toBe(JSON_RPC_ERRORS.invalidRequest)
})

test("a non-string method is refused with its id, and a method-less request without one", async () => {
  const h = harness()
  expect(await h.send('{"jsonrpc":"2.0","id":3,"method":5}')).toEqual({
    jsonrpc: "2.0",
    id: 3,
    error: { code: JSON_RPC_ERRORS.invalidRequest, message: "method must be a string" },
  })
  expect(await h.send('{"jsonrpc":"2.0","id":4}')).toEqual({
    jsonrpc: "2.0",
    id: null,
    error: { code: JSON_RPC_ERRORS.invalidRequest, message: "method is required" },
  })
})

test("a reply to a request this server never sent, and a blank line, are ignored", async () => {
  const h = harness()
  expect(await h.send('{"jsonrpc":"2.0","id":9,"result":{}}')).toBeUndefined()
  expect(await h.send('{"jsonrpc":"2.0","id":9,"error":{"code":-1,"message":"x"}}')).toBeUndefined()
  expect(await h.send("   ")).toBeUndefined()
})

test("a request with a null id is answered with a null id", async () => {
  const h = harness()
  expect(await h.send('{"jsonrpc":"2.0","id":null,"method":"ping"}')).toEqual({
    jsonrpc: "2.0",
    id: null,
    result: {},
  })
})

test("tools/list returns exactly the registered definitions with their input schema", async () => {
  const tools = [fixtureTool("alpha"), fixtureTool("beta")]
  const h = harness({ tools })
  await initialize(h)
  expect(await h.send('{"jsonrpc":"2.0","id":5,"method":"tools/list"}')).toEqual({
    jsonrpc: "2.0",
    id: 5,
    result: { tools },
  })
})

test("duplicate tool names are refused when the protocol is built", () => {
  expect(() => harness({ tools: [fixtureTool("same"), fixtureTool("same")] })).toThrow(
    "duplicate MCP tool name: same",
  )
})
