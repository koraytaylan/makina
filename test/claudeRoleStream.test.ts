import { expect, test } from "bun:test"
import { parseRoleStreamLine } from "../src/claude/roleStream.ts"

const SESSION_ID = "6f1c2a4e-8b7d-4c3a-9e2f-1a2b3c4d5e6f"

const line = (record: unknown): string => JSON.stringify(record)

const usage = {
  input_tokens: 2,
  output_tokens: 9,
  cache_read_input_tokens: 11,
  cache_creation_input_tokens: 14,
  output_tokens_details: { thinking_tokens: 4 },
}

test("an init record is classified with the session, checkout, permission mode, model, tools and MCP servers", () => {
  const parsed = parseRoleStreamLine(
    line({
      type: "system",
      subtype: "init",
      session_id: SESSION_ID,
      cwd: "/checkout",
      permissionMode: "dontAsk",
      model: "claude-haiku-5-5",
      tools: ["Read", "Write"],
      mcp_servers: [{ name: "makina", status: "connected" }],
    }),
  )
  expect(parsed).toEqual({
    kind: "init",
    sessionId: SESSION_ID,
    cwd: "/checkout",
    permissionMode: "dontAsk",
    model: "claude-haiku-5-5",
    tools: ["Read", "Write"],
    mcpServers: [{ name: "makina", status: "connected" }],
  })
})

test("an assistant record carries its message usage, and a message without usage reports none", () => {
  const messageUsage = {
    input_tokens: 2,
    output_tokens: 9,
    cache_read_input_tokens: 11,
    cache_creation_input_tokens: 14,
    output_tokens_details: { thinking_tokens: 4 },
  }
  const withUsage = parseRoleStreamLine(
    line({
      type: "assistant",
      message: {
        id: "msg_u",
        model: "claude-haiku-5-5",
        stop_reason: null,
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
      message: { id: "msg_n", model: "claude-haiku-5-5", stop_reason: null, content: [] },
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
        stop_reason: "end_turn",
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
      is_error: false,
      result: "OK",
      session_id: SESSION_ID,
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

test("a result without thinking tokens reports zero reasoning", () => {
  const parsed = parseRoleStreamLine(
    line({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "OK",
      session_id: SESSION_ID,
      usage: {
        input_tokens: 1,
        output_tokens: 3,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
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
      is_error: true,
      result: "Request interrupted",
      session_id: SESSION_ID,
      usage,
    }),
  )
  expect(withText).toMatchObject({ outcome: "failed", error: "Request interrupted" })
  const withoutText = parseRoleStreamLine(
    line({
      type: "result",
      subtype: "error_max_turns",
      is_error: true,
      result: "",
      session_id: SESSION_ID,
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
      is_error: true,
      result: "API error",
      session_id: SESSION_ID,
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
        is_error: false,
        result: "OK",
        session_id: SESSION_ID,
        usage: { ...usage, output_tokens: 1, output_tokens_details: { thinking_tokens: 2 } },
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
        is_error: false,
        result: "OK",
        session_id: SESSION_ID,
      }),
    ),
  ).toThrow("role stream field usage is not a record")
  expect(() =>
    parseRoleStreamLine(
      line({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "OK",
        session_id: SESSION_ID,
        usage: { ...usage, input_tokens: -1 },
      }),
    ),
  ).toThrow("role usage input_tokens is not a non-negative integer")
  expect(() =>
    parseRoleStreamLine(
      line({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "OK",
        session_id: SESSION_ID,
        usage: { ...usage, output_tokens_details: "many" },
      }),
    ),
  ).toThrow("role usage output_tokens_details is not a record")
})

test("a successful control response carries its payload", () => {
  expect(
    parseRoleStreamLine(
      line({
        type: "control_response",
        response: { subtype: "success", request_id: "req-1", response: { pid: 42 } },
      }),
    ),
  ).toEqual({ kind: "control", requestId: "req-1", error: undefined, response: { pid: 42 } })
  expect(
    parseRoleStreamLine(
      line({ type: "control_response", response: { subtype: "success", request_id: "req-2" } }),
    ),
  ).toEqual({ kind: "control", requestId: "req-2", error: undefined, response: {} })
})

test("an error control response carries its error text", () => {
  expect(
    parseRoleStreamLine(
      line({
        type: "control_response",
        response: { subtype: "error", request_id: "req-3", error: "nothing to interrupt" },
      }),
    ),
  ).toEqual({ kind: "control", requestId: "req-3", error: "nothing to interrupt", response: {} })
  expect(
    parseRoleStreamLine(
      line({ type: "control_response", response: { subtype: "error", request_id: "req-4" } }),
    ),
  ).toMatchObject({ error: "unspecified error" })
})

test("a control response of an unknown subtype is refused", () => {
  expect(() =>
    parseRoleStreamLine(
      line({ type: "control_response", response: { subtype: "pending", request_id: "req-5" } }),
    ),
  ).toThrow("role control response has an unknown subtype")
})

test("an automatic compaction is classified with its event id and pre-compaction size", () => {
  expect(
    parseRoleStreamLine(
      line({
        type: "system",
        subtype: "compact_boundary",
        uuid: "event-1",
        compact_metadata: { trigger: "auto", pre_tokens: 1000 },
      }),
    ),
  ).toEqual({
    kind: "event",
    event: { kind: "compaction", eventId: "event-1", trigger: "auto", preTokens: 1000 },
  })
})

test("a compaction without a pre-compaction size keeps it undefined", () => {
  expect(
    parseRoleStreamLine(
      line({
        type: "system",
        subtype: "compact_boundary",
        uuid: "event-2",
        compact_metadata: { trigger: "manual" },
      }),
    ),
  ).toEqual({
    kind: "event",
    event: { kind: "compaction", eventId: "event-2", trigger: "manual", preTokens: undefined },
  })
})

test("a compaction with an unknown trigger or a negative size is refused", () => {
  expect(() =>
    parseRoleStreamLine(
      line({
        type: "system",
        subtype: "compact_boundary",
        uuid: "e",
        compact_metadata: { trigger: "later" },
      }),
    ),
  ).toThrow("role compaction trigger is neither auto nor manual")
  expect(() =>
    parseRoleStreamLine(
      line({
        type: "system",
        subtype: "compact_boundary",
        uuid: "e",
        compact_metadata: { trigger: "auto", pre_tokens: -5 },
      }),
    ),
  ).toThrow("role compaction pre_tokens is not a non-negative integer")
})

test("records the engine keeps nothing from are recognised and ignored", () => {
  for (const record of [
    { type: "rate_limit_event" },
    { type: "user", message: {} },
    { type: "system", subtype: "status", status: "compacting" },
    { type: "stream_event" },
  ]) {
    expect(parseRoleStreamLine(line(record))).toEqual({ kind: "ignored" })
  }
})

test("a line that is not a JSON object with a type is refused", () => {
  expect(() => parseRoleStreamLine("not json")).toThrow()
  expect(() => parseRoleStreamLine("[1,2]")).toThrow(
    "role stream record is not a typed JSON object",
  )
  expect(() => parseRoleStreamLine(line({ no: "type" }))).toThrow(
    "role stream record is not a typed JSON object",
  )
})

test("an init with a malformed tool or MCP entry is refused", () => {
  const base = {
    type: "system",
    subtype: "init",
    session_id: SESSION_ID,
    cwd: "/c",
    permissionMode: "dontAsk",
    model: "m",
  }
  expect(() => parseRoleStreamLine(line({ ...base, tools: [1], mcp_servers: [] }))).toThrow(
    "role init lists a tool that is not a name",
  )
  expect(() => parseRoleStreamLine(line({ ...base, tools: [], mcp_servers: ["makina"] }))).toThrow(
    "role init lists an MCP server that is not a record",
  )
  expect(() => parseRoleStreamLine(line({ ...base, tools: "Read", mcp_servers: [] }))).toThrow(
    "role stream field tools is not an array",
  )
})

test("an assistant record with a malformed content block or stop reason is refused", () => {
  expect(() =>
    parseRoleStreamLine(
      line({
        type: "assistant",
        message: { id: "m", model: "x", stop_reason: null, content: [1] },
      }),
    ),
  ).toThrow("role assistant content block is not a record")
  expect(() =>
    parseRoleStreamLine(
      line({ type: "assistant", message: { id: "m", model: "x", stop_reason: 3, content: [] } }),
    ),
  ).toThrow("role assistant stop_reason is neither a string nor null")
  expect(() =>
    parseRoleStreamLine(
      line({
        type: "assistant",
        message: { id: "m", model: "x", stop_reason: null, content: "hi" },
      }),
    ),
  ).toThrow("role assistant content is not an array")
})
