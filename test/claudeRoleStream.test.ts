import { expect, test } from "bun:test"
import { ROLE_PERMISSION_MODE } from "../src/claude/roleSession.ts"
import { parseRoleStreamLine } from "../src/claude/roleStream.ts"
import { wireLine } from "./fixtures/claudeStubRecords.ts"

const SESSION_ID = "6f1c2a4e-8b7d-4c3a-9e2f-1a2b3c4d5e6f"

const line = (record: unknown): string => wireLine(record)

const usage = {
  inputTokens: 2,
  outputTokens: 9,
  cacheReadInputTokens: 11,
  cacheCreationInputTokens: 14,
  outputTokensDetails: { thinkingTokens: 4 },
}

test("an init record is classified with the session, checkout, permission mode, model, tools and MCP servers", () => {
  const parsed = parseRoleStreamLine(
    line({
      type: "system",
      subtype: "init",
      sessionId: SESSION_ID,
      cwd: "/checkout",
      permissionMode: ROLE_PERMISSION_MODE,
      model: "claude-haiku-5-5",
      tools: ["Read", "Write"],
      mcpServers: [{ name: "makina", status: "connected" }],
    }),
  )
  expect(parsed).toEqual({
    kind: "init",
    sessionId: SESSION_ID,
    cwd: "/checkout",
    permissionMode: ROLE_PERMISSION_MODE,
    model: "claude-haiku-5-5",
    tools: ["Read", "Write"],
    mcpServers: [{ name: "makina", status: "connected" }],
  })
})

test("an assistant record carries its message usage, and a message without usage reports none", () => {
  const messageUsage = {
    inputTokens: 2,
    outputTokens: 9,
    cacheReadInputTokens: 11,
    cacheCreationInputTokens: 14,
    outputTokensDetails: { thinkingTokens: 4 },
  }
  const withUsage = parseRoleStreamLine(
    line({
      type: "assistant",
      message: {
        id: "msg_u",
        model: "claude-haiku-5-5",
        stopReason: null,
        content: [],
        usage: messageUsage,
      },
    }),
  )
  expect(withUsage).toMatchObject({
    kind: "event",
    event: {
      kind: "assistant",
      tokens: { input: 2, output: 5, reasoning: 4, cacheRead: 11, cacheWrite: 14 },
    },
  })
  const withoutUsage = parseRoleStreamLine(
    line({
      type: "assistant",
      message: { id: "msg_n", model: "claude-haiku-5-5", stopReason: null, content: [] },
    }),
  )
  expect(withoutUsage).toMatchObject({
    kind: "event",
    event: {
      kind: "assistant",
      tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    },
  })
})

test("an assistant record keeps its text blocks in order and no tool-use text", () => {
  const parsed = parseRoleStreamLine(
    line({
      type: "assistant",
      message: {
        id: "msg_1",
        model: "claude-haiku-5-5",
        stopReason: "end_turn",
        content: [
          { type: "text", text: "ALPHA" },
          { type: "tool_use", id: "t", name: "Read", input: {} },
          { type: "text", text: "-7" },
        ],
      },
    }),
  )
  expect(parsed).toEqual({
    kind: "event",
    event: {
      kind: "assistant",
      messageId: "msg_1",
      text: "ALPHA-7",
      model: "claude-haiku-5-5",
      stopReason: "end_turn",
      tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    },
  })
})

test("a successful result settles succeeded with its usage split into a partition of the billed counts", () => {
  const parsed = parseRoleStreamLine(
    line({
      type: "result",
      subtype: "success",
      isError: false,
      result: "OK",
      sessionId: SESSION_ID,
      usage,
    }),
  )
  expect(parsed).toEqual({
    kind: "result",
    sessionId: SESSION_ID,
    outcome: "succeeded",
    error: undefined,
    tokens: { input: 2, output: 5, reasoning: 4, cacheRead: 11, cacheWrite: 14 },
  })
})

test("an API failure's null thinking details read as no reasoning, so its error text is kept", () => {
  const failure = parseRoleStreamLine(
    wireLine({
      type: "assistant",
      message: {
        id: "msg_err",
        model: "<synthetic>",
        stopReason: "stop_sequence",
        content: [{ type: "text", text: "API Error: 400 forced" }],
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          outputTokensDetails: null,
        },
      },
    }),
  )
  expect(failure).toMatchObject({
    kind: "event",
    event: { kind: "assistant", tokens: { output: 0, reasoning: 0 } },
  })
  const settled = parseRoleStreamLine(
    wireLine({
      type: "result",
      subtype: "success",
      isError: true,
      result: "API Error: 400 forced",
      sessionId: SESSION_ID,
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        outputTokensDetails: { thinkingTokens: 0 },
      },
    }),
  )
  expect(settled).toMatchObject({
    kind: "result",
    outcome: "failed",
    error: "API Error: 400 forced",
  })
})

test("a result without thinking tokens reports zero reasoning", () => {
  const parsed = parseRoleStreamLine(
    line({
      type: "result",
      subtype: "success",
      isError: false,
      result: "OK",
      sessionId: SESSION_ID,
      usage: {
        inputTokens: 1,
        outputTokens: 3,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
      },
    }),
  )
  expect(parsed).toMatchObject({ tokens: { output: 3, reasoning: 0 } })
})

test("an errored result settles failed with its text, or its subtype when it has no text", () => {
  const withText = parseRoleStreamLine(
    line({
      type: "result",
      subtype: "error_during_execution",
      isError: true,
      result: "Request interrupted",
      sessionId: SESSION_ID,
      usage,
    }),
  )
  expect(withText).toMatchObject({ outcome: "failed", error: "Request interrupted" })
  const withoutText = parseRoleStreamLine(
    line({
      type: "result",
      subtype: "error_max_turns",
      isError: true,
      result: "",
      sessionId: SESSION_ID,
      usage,
    }),
  )
  expect(withoutText).toMatchObject({ outcome: "failed", error: "error_max_turns" })
})

test("a success subtype marked as an error is not a succeeded turn", () => {
  const parsed = parseRoleStreamLine(
    line({
      type: "result",
      subtype: "success",
      isError: true,
      result: "API error",
      sessionId: SESSION_ID,
      usage,
    }),
  )
  expect(parsed).toMatchObject({ outcome: "failed", error: "API error" })
})

test("a result whose thinking tokens exceed its output tokens is refused", () => {
  expect(() =>
    parseRoleStreamLine(
      line({
        type: "result",
        subtype: "success",
        isError: false,
        result: "OK",
        sessionId: SESSION_ID,
        usage: { ...usage, outputTokens: 1, outputTokensDetails: { thinkingTokens: 2 } },
      }),
    ),
  ).toThrow("role usage reports more thinking tokens than output tokens")
})

test("a result with a missing or negative usage count is refused", () => {
  expect(() =>
    parseRoleStreamLine(
      line({
        type: "result",
        subtype: "success",
        isError: false,
        result: "OK",
        sessionId: SESSION_ID,
      }),
    ),
  ).toThrow("role stream field usage is not a record")
  expect(() =>
    parseRoleStreamLine(
      line({
        type: "result",
        subtype: "success",
        isError: false,
        result: "OK",
        sessionId: SESSION_ID,
        usage: { ...usage, inputTokens: -1 },
      }),
    ),
  ).toThrow("role usage input_tokens is not a non-negative integer")
  expect(() =>
    parseRoleStreamLine(
      line({
        type: "result",
        subtype: "success",
        isError: false,
        result: "OK",
        sessionId: SESSION_ID,
        usage: { ...usage, outputTokensDetails: "many" },
      }),
    ),
  ).toThrow("role usage output_tokens_details is not a record")
})
