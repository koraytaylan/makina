import { afterEach, expect, test } from "bun:test"
import { Buffer } from "node:buffer"
import type { McpToolDefinition } from "../src/claude/contract.ts"
import {
  createLineFramer,
  createMcpProtocol,
  type FramedLine,
  JSON_RPC_ERRORS,
  MAX_MCP_LINE_BYTES,
  type McpProtocol,
  type McpProtocolOptions,
} from "../src/claude/mcpProtocol.ts"
import { mcpToolNameOf, toMcpTool } from "../src/claude/toolMapping.ts"
import { compareCodeUnits } from "../src/compare.ts"
import { MAKINA_PERMISSIONS } from "../src/permissions.ts"
import type { MakinaTool } from "../src/plugin.ts"
import { verifyToolDefinition } from "../src/verifyTool.ts"

/** Model-facing names of the core tools, in code-unit order. */
const CORE_TOOL_NAMES = [
  "config",
  "implement",
  "plan",
  "repair",
  "repair_feedback",
  "task",
  "validate_plan",
  "verify",
] as const

/** Count of "é": each is one UTF-16 unit but two UTF-8 bytes, so the line passes the unit check and fails the byte cap. */
const TWO_BYTE_UNITS = 600_000
/** Units of an over-cap line delivered in the first chunk, before its newline arrives. */
const FIRST_CHUNK_UNITS = 600_000
/** Length of an ASCII line exactly one unit past the cap. */
const OVER_CAP_BY_ONE = MAX_MCP_LINE_BYTES + 1
/** Units fed after the cap is passed, all of which the framer must discard. */
const DISCARDED_TAIL_UNITS = 1000

const SERVER_INFO = { name: "makina", version: "unversioned" } as const
const INITIALIZE = JSON.stringify({
  jsonrpc: "2.0",
  id: 0,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "t", version: "0" },
  },
})

const controllers: AbortController[] = []

afterEach(() => {
  for (const controller of controllers.splice(0)) controller.abort()
})

function signal(): AbortSignal {
  const controller = new AbortController()
  controllers.push(controller)
  return controller.signal
}

function fixtureTool(name: string): McpToolDefinition {
  return { name, description: `${name} tool`, inputSchema: { type: "object", properties: {} } }
}

interface Harness {
  readonly protocol: McpProtocol
  readonly calls: Array<{ name: string; input: Readonly<Record<string, unknown>> }>
  /** Sends one raw text line and parses the reply; undefined when no reply is owed. */
  readonly send: (text: string) => Promise<unknown>
}

function harness(options: Partial<McpProtocolOptions> = {}): Harness {
  const calls: Harness["calls"] = []
  const protocol = createMcpProtocol({
    serverInfo: SERVER_INFO,
    tools: options.tools ?? [fixtureTool("echo")],
    callTool:
      options.callTool ??
      ((name, input) => {
        calls.push({ name, input })
        return Promise.resolve({ content: JSON.stringify({ name, input }) })
      }),
  })
  const sig = signal()
  return {
    protocol,
    calls,
    send: async (text) => {
      const reply = await protocol.handle({ kind: "line", text }, sig)
      return reply === undefined ? undefined : JSON.parse(reply)
    },
  }
}

/** Sends the mandatory initialize so tools/list and tools/call are allowed. */
async function initialize(h: Harness): Promise<void> {
  await h.send(INITIALIZE)
}

test("framer splits complete lines in one chunk and keeps a partial line for the next chunk", () => {
  const framer = createLineFramer()
  expect(framer.push('{"a":1}\n{"b"')).toEqual([{ kind: "line", text: '{"a":1}' }])
  expect(framer.push(":2}\n")).toEqual([{ kind: "line", text: '{"b":2}' }])
  expect(framer.end()).toEqual([])
})

test("framer drops a trailing carriage return and flushes an unterminated final line at end of input", () => {
  const framer = createLineFramer()
  expect(framer.push('{"a":1}\r\n')).toEqual([{ kind: "line", text: '{"a":1}' }])
  expect(framer.push('{"b":2}')).toEqual([])
  expect(framer.end()).toEqual([{ kind: "line", text: '{"b":2}' }])
  expect(framer.end()).toEqual([])
})

test("framer reports an over-cap line once, skips its remainder, and resumes at the next line", () => {
  const framer = createLineFramer()
  const oversize = "x".repeat(OVER_CAP_BY_ONE)
  expect(framer.push(oversize.slice(0, FIRST_CHUNK_UNITS))).toEqual([])
  expect(framer.push(`${oversize.slice(FIRST_CHUNK_UNITS)}\n{"ok":true}\n`)).toEqual([
    { kind: "oversize" },
    { kind: "line", text: '{"ok":true}' },
  ])
})

test("framer reports an unterminated over-cap line as soon as it passes the cap and discards the rest", () => {
  const framer = createLineFramer()
  expect(framer.push("x".repeat(OVER_CAP_BY_ONE))).toEqual([{ kind: "oversize" }])
  expect(framer.push("y".repeat(DISCARDED_TAIL_UNITS))).toEqual([])
  expect(framer.push('y\n{"next":1}\n')).toEqual([{ kind: "line", text: '{"next":1}' }])
  expect(framer.end()).toEqual([])
})

test("framer refuses a complete line whose UTF-8 bytes exceed the cap even when its UTF-16 length does not", () => {
  const framer = createLineFramer()
  const text = "é".repeat(TWO_BYTE_UNITS)
  expect(text.length).toBeLessThan(MAX_MCP_LINE_BYTES)
  expect(Buffer.byteLength(text, "utf8")).toBeGreaterThan(MAX_MCP_LINE_BYTES)
  expect(framer.push(`${text}\n`)).toEqual([{ kind: "oversize" }])
})

test("protocol answers an oversize marker with an id-less invalid-request error", async () => {
  const h = harness()
  const reply = await h.protocol.handle({ kind: "oversize" }, signal())
  expect(JSON.parse(reply ?? "null")).toEqual({
    jsonrpc: "2.0",
    id: null,
    error: {
      code: JSON_RPC_ERRORS.invalidRequest,
      message: `message exceeds ${MAX_MCP_LINE_BYTES} bytes`,
    },
  })
})

test("protocol refuses a line over the cap in bytes even when it is handed over as a plain line", async () => {
  const h = harness()
  const text = `{"jsonrpc":"2.0","id":1,"method":"ping","params":"${"é".repeat(TWO_BYTE_UNITS)}"}`
  const reply = await h.protocol.handle({ kind: "line", text }, signal())
  expect(JSON.parse(reply ?? "null").error.code).toBe(JSON_RPC_ERRORS.invalidRequest)
})

test("protocol accepts a line of exactly the cap in bytes", async () => {
  const h = harness()
  const prefix = '{"jsonrpc":"2.0","id":7,"method":"ping","params":{"pad":"'
  const suffix = '"}}'
  const padding = "a".repeat(MAX_MCP_LINE_BYTES - prefix.length - suffix.length)
  const text = `${prefix}${padding}${suffix}`
  expect(Buffer.byteLength(text, "utf8")).toBe(MAX_MCP_LINE_BYTES)
  expect(await h.send(text)).toEqual({ jsonrpc: "2.0", id: 7, result: {} })
})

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
  expect(reply.result.protocolVersion).toBe("2025-06-18")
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

test("every permission maps to its bare name with no makina prefix", () => {
  const names = Object.values(MAKINA_PERMISSIONS).map((permission) => mcpToolNameOf(permission))
  expect([...names].sort(compareCodeUnits)).toEqual([
    "config",
    "implement",
    "plan",
    "repair",
    "repair_feedback",
    "task",
    "verify",
  ])
  for (const name of names) {
    expect(name.startsWith("makina")).toBe(false)
  }
})

test("a permission-bearing tool keeps its description and schema and takes its permission's bare name", () => {
  const core: MakinaTool = {
    name: "plan",
    description: "plans",
    input: { type: "object", properties: { plan: { type: "string" } } },
    permission: MAKINA_PERMISSIONS.plan,
    execute: () => Promise.resolve({ content: "" }),
  }
  expect(toMcpTool(core)).toEqual({
    name: "plan",
    description: "plans",
    inputSchema: { type: "object", properties: { plan: { type: "string" } } },
  })
})

test("a tool without a permission keeps its own bare name", () => {
  const validate: MakinaTool = {
    name: "validate_plan",
    description: "validates",
    input: { type: "object" },
    execute: () => Promise.resolve({ content: "" }),
  }
  expect(toMcpTool(validate).name).toBe("validate_plan")
})

test("tools/list advertises exactly the core tool names", async () => {
  const stub = (name: string, permission?: MakinaTool["permission"]): MakinaTool => ({
    name,
    description: `${name} tool`,
    input: { type: "object" },
    ...(permission === undefined ? {} : { permission }),
    execute: () => Promise.resolve({ content: "" }),
  })
  const core: MakinaTool[] = [
    stub("plan", MAKINA_PERMISSIONS.plan),
    stub("repair_feedback", MAKINA_PERMISSIONS.repairFeedback),
    stub("repair", MAKINA_PERMISSIONS.repair),
    stub("config", MAKINA_PERMISSIONS.config),
    stub("implement", MAKINA_PERMISSIONS.implement),
    stub("task", MAKINA_PERMISSIONS.task),
    stub("validate_plan"),
    verifyToolDefinition(),
  ]
  const h = harness({ tools: core.map(toMcpTool) })
  await initialize(h)
  const reply = (await h.send('{"jsonrpc":"2.0","id":13,"method":"tools/list"}')) as {
    result: { tools: McpToolDefinition[] }
  }
  expect(reply.result.tools.map((tool) => tool.name).sort(compareCodeUnits)).toEqual([
    ...CORE_TOOL_NAMES,
  ])
})
