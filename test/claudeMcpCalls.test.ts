import { expect, test } from "bun:test"
import { mcpTextResult } from "../src/claude/contract.ts"
import { callCoreTool } from "../src/claude/lifecycle.ts"
import { type FramedLine, JSON_RPC_ERRORS } from "../src/claude/mcpMessages.ts"
import type { McpRouter } from "../src/claude/mcpProtocol.ts"
import { MAX_IN_FLIGHT_REQUESTS, serveMcp } from "../src/claude/mcpServe.ts"
import type { MakinaTool } from "../src/plugin.ts"
import {
  fixtureTool,
  type HarnessToolOutput,
  harness,
  INITIALIZE,
  initialize,
  POLL_ATTEMPTS,
  signal,
} from "./claudeMcpHarness.ts"
import { pollUntil, within } from "./timing.ts"

const POLL_INTERVAL_MS = 2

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
    ["[1]", '"text"', "7", "null", "true"].map((args, index) =>
      h.send(
        `{"jsonrpc":"2.0","id":${index},"method":"tools/call","params":{"name":"echo","arguments":${args}}}`,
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
    ["{}", '{"name":3}', "[]", "null"].map((params, index) =>
      h.send(`{"jsonrpc":"2.0","id":${index},"method":"tools/call","params":${params}}`),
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

/** A tool body that holds its call until the test releases it, recording each call's signal. */
function heldCalls() {
  const releases: Array<() => void> = []
  const signals: AbortSignal[] = []
  const callTool = (_name: string, _input: unknown, callSignal: AbortSignal) => {
    signals.push(callSignal)
    return new Promise<HarnessToolOutput>((resolve) => {
      releases.push(() => resolve({ content: "done" }))
    })
  }
  return { callTool, releases, signals }
}

test("a cancelled tools/call is aborted and owes no response", async () => {
  const aborted: boolean[] = []
  const h = harness({
    callTool: (_name, _input, callSignal) =>
      new Promise<HarnessToolOutput>((resolve) => {
        callSignal.addEventListener(
          "abort",
          () => {
            aborted.push(callSignal.aborted)
            resolve({ content: "stopped", isError: true })
          },
          { once: true },
        )
      }),
  })
  await initialize(h)
  const pending = h.protocol.handle({
    kind: "line",
    text: '{"jsonrpc":"2.0","id":41,"method":"tools/call","params":{"name":"echo"}}',
  })
  expect(
    await pollUntil(() => h.calls.length === 1, {
      attempts: POLL_ATTEMPTS,
      intervalMs: POLL_INTERVAL_MS,
    }),
  ).toBe(true)
  const cancellation = `{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":41,"reason":"SdkError: Request timed out"}}`
  expect(await h.protocol.handle({ kind: "line", text: cancellation })).toBeUndefined()
  expect(await within(pending, "cancelled call")).toBeUndefined()
  expect(aborted).toEqual([true])
})

test("a cancellation naming an id that is not in flight is ignored, and later requests are served", async () => {
  const h = harness()
  await initialize(h)
  expect(
    await h.protocol.handle({
      kind: "line",
      text: '{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":99}}',
    }),
  ).toBeUndefined()
  expect(await h.send('{"jsonrpc":"2.0","id":3,"method":"ping"}')).toEqual({
    jsonrpc: "2.0",
    id: 3,
    result: {},
  })
})

test("a request reusing the id of one still in flight is refused, and the first is still answered", async () => {
  const held = heldCalls()
  const h = harness({ callTool: held.callTool })
  await initialize(h)
  const first = h.protocol.handle({
    kind: "line",
    text: '{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"echo"}}',
  })
  expect(
    await pollUntil(() => held.signals.length === 1, {
      attempts: POLL_ATTEMPTS,
      intervalMs: POLL_INTERVAL_MS,
    }),
  ).toBe(true)
  expect(await h.send('{"jsonrpc":"2.0","id":5,"method":"ping"}')).toEqual({
    jsonrpc: "2.0",
    id: 5,
    error: {
      code: JSON_RPC_ERRORS.invalidRequest,
      message: "a request with this id is already in flight",
    },
  })
  held.releases[0]?.()
  expect(await within(first, "first call")).toBe(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 5,
      result: { content: [{ type: "text", text: "done" }], isError: false },
    }),
  )
})

test("the serve loop reads a line only once a slot of the in-flight cap is free", async () => {
  const held = heldCalls()
  const router: McpRouter = {
    list: () => [fixtureTool("echo")],
    call: (name, args, callSignal) =>
      held
        .callTool(name, args, callSignal)
        .then((output) => mcpTextResult(output.content, output.isError === true)),
  }
  let pulled = 0
  const queue = [
    INITIALIZE,
    ...Array.from(
      { length: MAX_IN_FLIGHT_REQUESTS + 1 },
      (_, index) =>
        `{"jsonrpc":"2.0","id":${index + 1},"method":"tools/call","params":{"name":"echo"}}`,
    ),
  ]
  const lines: AsyncIterable<FramedLine> = {
    [Symbol.asyncIterator]: () => ({
      next: () => {
        pulled += 1
        const text = queue.shift()
        if (text === undefined) {
          return Promise.resolve({ done: true, value: undefined })
        }
        return Promise.resolve({ done: false, value: { kind: "line", text } })
      },
    }),
  }
  const replies: string[] = []
  const serving = serveMcp(lines, (line) => replies.push(line), signal(), router)
  const full = await pollUntil(() => held.signals.length === MAX_IN_FLIGHT_REQUESTS, {
    attempts: POLL_ATTEMPTS,
    intervalMs: POLL_INTERVAL_MS,
  })
  expect(full).toBe(true)
  expect(pulled).toBe(MAX_IN_FLIGHT_REQUESTS + 1)
  held.releases[0]?.()
  const admitted = await pollUntil(() => held.signals.length === MAX_IN_FLIGHT_REQUESTS + 1, {
    attempts: POLL_ATTEMPTS,
    intervalMs: POLL_INTERVAL_MS,
  })
  expect(admitted).toBe(true)
  for (const release of held.releases) {
    release()
  }
  await within(serving, "serve loop")
  expect(replies).toHaveLength(MAX_IN_FLIGHT_REQUESTS + 2)
})
