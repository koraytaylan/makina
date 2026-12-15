import { expect, test } from "bun:test"
import {
  CLEARED_REASONING,
  CLEARED_TOOL_OUTPUT,
  CONTEXT_CLEAR_TARGET_BYTES,
  CONTEXT_CLEAR_TRIGGER_BYTES,
  clearOldContext,
  KEPT_RECENT_REASONING_PARTS,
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
  clearOldContext(messages, cleared)
  expect(JSON.stringify(messages)).toBe(before)
  expect(cleared.size).toBe(0)
})

test("an oversized request clears its oldest outputs down to the target, keeping recent ones and prompts", () => {
  const messages = request(OUTPUTS)
  const cleared = new Set<string>()
  clearOldContext(messages, cleared)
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
  clearOldContext(first, cleared)
  const clearedFirst = new Set(cleared)
  // One more small step stays under the trigger: no new pass, the same prefix.
  const next = request(OUTPUTS + 1)
  clearOldContext(next, cleared)
  expect(cleared).toEqual(clearedFirst)
  expect(JSON.stringify(next.slice(0, first.length))).toBe(JSON.stringify(first))
})

test("the most recent outputs are never cleared, even when they alone exceed the trigger", () => {
  const messages = request(KEPT_RECENT_TOOL_OUTPUTS, CONTEXT_CLEAR_TRIGGER_BYTES)
  const cleared = new Set<string>()
  clearOldContext(messages, cleared)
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
  clearOldContext(messages, new Set())
  expect(messages.every((message) => message instanceof HostMessage)).toBe(true)
  expect(JSON.stringify(messages)).toContain(CLEARED_TOOL_OUTPUT)
})

/** Assistant steps that each think `bytes` of reasoning, reply briefly and call one small tool. */
function thinkingRequest(count: number, reasoning: (index: number) => object): RequestMessage[] {
  const messages: RequestMessage[] = [{ content: [{ type: "text", text: "the task prompt" }] }]
  for (let index = 0; index < count; index += 1) {
    messages.push({
      content: [
        reasoning(index),
        { type: "text", text: `reply ${index}` },
        { type: "tool-call", id: `call-${index}`, name: "read" },
      ],
    })
    messages.push({
      content: [
        { type: "tool-result", id: `call-${index}`, result: { type: "text", value: "ok" } },
      ],
    })
  }
  return messages
}

function plainReasoning(index: number): object {
  return { type: "reasoning", text: `${index}:${"t".repeat(OUTPUT_BYTES)}` }
}

function reasoningTexts(messages: RequestMessage[]): string[] {
  return messages.flatMap((message) =>
    (message.content as Array<{ type: string; text?: string }>)
      .filter((part) => part.type === "reasoning")
      .map((part) => String(part.text)),
  )
}

test("an oversized request clears its oldest plain reasoning, keeping recent reasoning, replies and tool calls", () => {
  const messages = thinkingRequest(OUTPUTS, plainReasoning)
  const cleared = new Set<string>()
  clearOldContext(messages, cleared)
  const texts = reasoningTexts(messages)
  expect(Buffer.byteLength(JSON.stringify(messages))).toBeLessThanOrEqual(
    CONTEXT_CLEAR_TARGET_BYTES,
  )
  const clearedCount = texts.filter((text) => text === CLEARED_REASONING).length
  expect(clearedCount).toBeGreaterThan(0)
  for (const [index, text] of texts.entries()) {
    expect(text === CLEARED_REASONING).toBe(index < clearedCount)
  }
  for (const text of texts.slice(-KEPT_RECENT_REASONING_PARTS)) {
    expect(text).not.toBe(CLEARED_REASONING)
  }
  const serialized = JSON.stringify(messages)
  for (let index = 0; index < OUTPUTS; index += 1) {
    expect(serialized).toContain(`"reply ${index}"`)
    expect(serialized).toContain(`"call-${index}"`)
  }
})

test("cleared reasoning stays cleared on later requests, so the request prefix stays stable", () => {
  const cleared = new Set<string>()
  const first = thinkingRequest(OUTPUTS, plainReasoning)
  clearOldContext(first, cleared)
  const clearedFirst = new Set(cleared)
  const next = thinkingRequest(OUTPUTS + 1, plainReasoning)
  clearOldContext(next, cleared)
  expect(cleared).toEqual(clearedFirst)
  expect(JSON.stringify(next.slice(0, first.length))).toBe(JSON.stringify(first))
})

test("encrypted, signed or structured reasoning is never cleared, even past the trigger", () => {
  const verified = [
    (index: number) => ({ ...plainReasoning(index), encrypted: "opaque" }),
    (index: number) => ({
      ...plainReasoning(index),
      providerMetadata: { anthropic: { signature: "sig" } },
    }),
    (index: number) => ({
      ...plainReasoning(index),
      providerMetadata: { openrouter: { reasoningDetails: [{ type: "reasoning.text" }] } },
    }),
  ]
  for (const reasoning of verified) {
    const messages = thinkingRequest(OUTPUTS, reasoning)
    const before = JSON.stringify(messages)
    const cleared = new Set<string>()
    clearOldContext(messages, cleared)
    expect(JSON.stringify(messages)).toBe(before)
    expect(cleared.size).toBe(0)
  }
})

test("reasoning carrying only its replay field is plain and is cleared", () => {
  const messages = thinkingRequest(OUTPUTS, (index) => ({
    ...plainReasoning(index),
    providerMetadata: { ollama: { reasoningField: "reasoning" } },
  }))
  clearOldContext(messages, new Set())
  expect(reasoningTexts(messages)).toContain(CLEARED_REASONING)
})

test("a tool output shorter than the cleared note is never replaced by it", () => {
  const messages = thinkingRequest(OUTPUTS, plainReasoning)
  clearOldContext(messages, new Set())
  expect(JSON.stringify(messages)).not.toContain(CLEARED_TOOL_OUTPUT)
})

test("a tool-result part whose result is undefined is ignored without throwing", () => {
  const messages = thinkingRequest(OUTPUTS, plainReasoning)
  messages.unshift({ content: [{ type: "tool-result", id: "call-undef", result: undefined }] })
  const cleared = new Set<string>()
  expect(() => clearOldContext(messages, cleared)).not.toThrow()
  expect(cleared.has("call-undef")).toBe(false)
})
