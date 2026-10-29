import { expect, test } from "bun:test"
import {
  CLEARED_TOOL_OUTPUT,
  CONTEXT_CLEAR_TARGET_BYTES,
  CONTEXT_CLEAR_TRIGGER_BYTES,
  clearOldToolOutputs,
  KEPT_RECENT_TOOL_OUTPUTS,
  type RequestMessage,
} from "../src/contextBudget.ts"

/** One tool output this large pushes a few dozen outputs past the clearing trigger. */
const OUTPUT_BYTES = 20_000
const OUTPUTS = Math.ceil(CONTEXT_CLEAR_TRIGGER_BYTES / OUTPUT_BYTES) + KEPT_RECENT_TOOL_OUTPUTS

/** A request with a user prompt and `count` tool call/result pairs of `bytes` each. */
function request(count: number, bytes = OUTPUT_BYTES): RequestMessage[] {
  const messages: RequestMessage[] = [{ content: [{ type: "text", text: "the task prompt" }] }]
  for (let index = 0; index < count; index += 1) {
    messages.push({ content: [{ type: "tool-call", id: `call-${index}`, name: "read" }] })
    messages.push({
      content: [
        {
          type: "tool-result",
          id: `call-${index}`,
          name: "read",
          result: { type: "text", value: `${index}:${"x".repeat(bytes)}` },
        },
      ],
    })
  }
  return messages
}

function results(messages: RequestMessage[]): Array<{ id: string; value: string }> {
  return messages.flatMap((message) =>
    (message.content as Array<{ type: string; id: string; result?: { value: string } }>)
      .filter((part) => part.type === "tool-result")
      .map((part) => ({ id: part.id, value: String(part.result?.value) })),
  )
}

test("a request within the trigger is sent unchanged", () => {
  const messages = request(KEPT_RECENT_TOOL_OUTPUTS * 2)
  const before = JSON.stringify(messages)
  const cleared = new Set<string>()
  clearOldToolOutputs(messages, cleared)
  expect(JSON.stringify(messages)).toBe(before)
  expect(cleared.size).toBe(0)
})

test("an oversized request clears its oldest outputs down to the target, keeping recent ones and prompts", () => {
  const messages = request(OUTPUTS)
  const cleared = new Set<string>()
  clearOldToolOutputs(messages, cleared)
  const outputs = results(messages)
  expect(Buffer.byteLength(JSON.stringify(messages))).toBeLessThanOrEqual(
    CONTEXT_CLEAR_TARGET_BYTES,
  )
  expect(cleared.size).toBeGreaterThan(0)
  // Clearing is a prefix of the oldest outputs, and the most recent ones stay verbatim.
  for (const [index, output] of outputs.entries()) {
    expect(output.value === CLEARED_TOOL_OUTPUT).toBe(index < cleared.size)
  }
  for (const output of outputs.slice(-KEPT_RECENT_TOOL_OUTPUTS)) {
    expect(output.value).not.toBe(CLEARED_TOOL_OUTPUT)
  }
  expect(JSON.stringify(messages[0])).toContain("the task prompt")
})

test("later requests clear the same outputs, so the request prefix stays stable between passes", () => {
  const cleared = new Set<string>()
  const first = request(OUTPUTS)
  clearOldToolOutputs(first, cleared)
  const clearedFirst = new Set(cleared)
  // One more small step stays under the trigger: no new pass, the same prefix.
  const next = request(OUTPUTS + 1)
  clearOldToolOutputs(next, cleared)
  expect(cleared).toEqual(clearedFirst)
  expect(JSON.stringify(next.slice(0, first.length))).toBe(JSON.stringify(first))
})

test("the most recent outputs are never cleared, even when they alone exceed the trigger", () => {
  const messages = request(KEPT_RECENT_TOOL_OUTPUTS, CONTEXT_CLEAR_TRIGGER_BYTES)
  const cleared = new Set<string>()
  clearOldToolOutputs(messages, cleared)
  expect(cleared.size).toBe(0)
  expect(results(messages).every((output) => output.value !== CLEARED_TOOL_OUTPUT)).toBe(true)
})

test("cleared messages and parts keep their prototypes, so host class instances stay instances", () => {
  class HostMessage {
    content: unknown[]
    constructor(content: unknown[]) {
      this.content = content
    }
  }
  const messages: RequestMessage[] = request(OUTPUTS).map(
    (message) => new HostMessage(message.content as unknown[]),
  )
  clearOldToolOutputs(messages, new Set())
  expect(messages.every((message) => message instanceof HostMessage)).toBe(true)
  expect(JSON.stringify(messages)).toContain(CLEARED_TOOL_OUTPUT)
})
