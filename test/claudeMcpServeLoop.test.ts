import { expect, test } from "bun:test"
import { mcpTextResult } from "../src/claude/contract.ts"
import type { FramedLine } from "../src/claude/mcpMessages.ts"
import type { McpRouter } from "../src/claude/mcpProtocol.ts"
import { serveMcp } from "../src/claude/mcpServe.ts"
import {
  fixtureTool,
  heldCalls,
  INITIALIZE,
  POLL_ATTEMPTS,
  POLL_INTERVAL_MS,
  signal,
} from "./claudeMcpHarness.ts"
import { pollUntil, within } from "./timing.ts"

/** Calls held at once in the serve-loop test: more than any single lane admits, so reading must not wait. */
const HELD_CALLS = 16
/** Id of the ping sent while the calls are held. */
const PING_ID = 100

test("the serve loop keeps reading while calls are held, so a ping is answered and a cancellation applied at once", async () => {
  const held = heldCalls()
  const router: McpRouter = {
    list: () => [fixtureTool("echo")],
    call: (name, args, callSignal) =>
      held
        .callTool(name, args, callSignal)
        .then((output) => mcpTextResult(output.content, output.isError === true)),
  }
  const callLines = Array.from(
    { length: HELD_CALLS },
    (_, index) =>
      `{"jsonrpc":"2.0","id":${index + 1},"method":"tools/call","params":{"name":"echo"}}`,
  )
  const queue = [
    INITIALIZE,
    ...callLines,
    `{"jsonrpc":"2.0","id":${PING_ID},"method":"ping"}`,
    `{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":1}}`,
  ]
  const lines: AsyncIterable<FramedLine> = {
    [Symbol.asyncIterator]: () => ({
      next: () => {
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
  expect(
    await pollUntil(() => held.signals.length === HELD_CALLS && replies.length >= 2, {
      attempts: POLL_ATTEMPTS,
      intervalMs: POLL_INTERVAL_MS,
    }),
  ).toBe(true)
  expect(replies.map((reply) => JSON.parse(reply).id)).toContain(PING_ID)
  expect(
    await pollUntil(() => held.signals[0]?.aborted === true, {
      attempts: POLL_ATTEMPTS,
      intervalMs: POLL_INTERVAL_MS,
    }),
  ).toBe(true)
  for (const release of held.releases) {
    release()
  }
  await within(serving, "serve loop")
  expect(replies.map((reply) => JSON.parse(reply).id)).not.toContain(1)
  // The initialize reply, the ping reply and every held call's reply except the cancelled one.
  expect(replies).toHaveLength(HELD_CALLS + 1)
})

test("a failed reply write fails the serve loop once its in-flight work settles", async () => {
  const router: McpRouter = {
    list: () => [fixtureTool("echo")],
    call: () => Promise.resolve(mcpTextResult("ok", false)),
  }
  const queue = [INITIALIZE, '{"jsonrpc":"2.0","id":1,"method":"ping"}']
  const lines: AsyncIterable<FramedLine> = {
    [Symbol.asyncIterator]: () => ({
      next: () => {
        const text = queue.shift()
        if (text === undefined) {
          return Promise.resolve({ done: true, value: undefined })
        }
        return Promise.resolve({ done: false, value: { kind: "line", text } })
      },
    }),
  }
  const serving = serveMcp(
    lines,
    () => {
      throw new Error("stdout closed")
    },
    signal(),
    router,
  )
  await expect(within(serving, "serve loop")).rejects.toThrow(
    "MCP stdio loop failed: stdout closed",
  )
})
