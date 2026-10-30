import { expect, test } from "bun:test"
import { ROLE_PERMISSION_MODE } from "../src/claude/roleSession.ts"
import { parseRoleStreamLine, UNSPECIFIED_CONTROL_ERROR } from "../src/claude/roleStream.ts"
import { SESSION_ID } from "./claudeRoleHarness.ts"
import { wireLine } from "./fixtures/claudeStubRecords.ts"

test("a successful control response carries its payload", () => {
  expect(
    parseRoleStreamLine(
      wireLine({
        type: "control_response",
        response: { subtype: "success", requestId: "req-1", response: { pid: 42 } },
      }),
    ),
  ).toEqual({ kind: "control", requestId: "req-1", error: undefined, response: { pid: 42 } })
  expect(
    parseRoleStreamLine(
      wireLine({ type: "control_response", response: { subtype: "success", requestId: "req-2" } }),
    ),
  ).toEqual({ kind: "control", requestId: "req-2", error: undefined, response: {} })
})

test("an error control response carries its error text", () => {
  expect(
    parseRoleStreamLine(
      wireLine({
        type: "control_response",
        response: { subtype: "error", requestId: "req-3", error: "nothing to interrupt" },
      }),
    ),
  ).toEqual({ kind: "control", requestId: "req-3", error: "nothing to interrupt", response: {} })
  expect(
    parseRoleStreamLine(
      wireLine({ type: "control_response", response: { subtype: "error", requestId: "req-4" } }),
    ),
  ).toMatchObject({ error: UNSPECIFIED_CONTROL_ERROR })
})

test("a control response of an unknown subtype is refused", () => {
  expect(() =>
    parseRoleStreamLine(
      wireLine({ type: "control_response", response: { subtype: "pending", requestId: "req-5" } }),
    ),
  ).toThrow("role control response has an unknown subtype")
})

test("an automatic compaction is classified with its event id and pre-compaction size", () => {
  expect(
    parseRoleStreamLine(
      wireLine({
        type: "system",
        subtype: "compact_boundary",
        uuid: "event-1",
        compactMetadata: { trigger: "auto", preTokens: 1000 },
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
      wireLine({
        type: "system",
        subtype: "compact_boundary",
        uuid: "event-2",
        compactMetadata: { trigger: "manual" },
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
      wireLine({
        type: "system",
        subtype: "compact_boundary",
        uuid: "e",
        compactMetadata: { trigger: "later" },
      }),
    ),
  ).toThrow("role compaction trigger is neither auto nor manual")
  expect(() =>
    parseRoleStreamLine(
      wireLine({
        type: "system",
        subtype: "compact_boundary",
        uuid: "e",
        compactMetadata: { trigger: "auto", preTokens: -5 },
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
    expect(parseRoleStreamLine(wireLine(record))).toEqual({ kind: "ignored" })
  }
})

test("a line that is not a JSON object with a type is refused", () => {
  expect(() => parseRoleStreamLine("not json")).toThrow()
  expect(() => parseRoleStreamLine("[1,2]")).toThrow(
    "role stream record is not a typed JSON object",
  )
  expect(() => parseRoleStreamLine(wireLine({ no: "type" }))).toThrow(
    "role stream record is not a typed JSON object",
  )
})

test("an init with a malformed tool or MCP entry is refused", () => {
  const base = {
    type: "system",
    subtype: "init",
    sessionId: SESSION_ID,
    cwd: "/c",
    permissionMode: ROLE_PERMISSION_MODE,
    model: "m",
  }
  expect(() => parseRoleStreamLine(wireLine({ ...base, tools: [1], mcpServers: [] }))).toThrow(
    "role init lists a tool that is not a name",
  )
  expect(() =>
    parseRoleStreamLine(wireLine({ ...base, tools: [], mcpServers: ["makina"] })),
  ).toThrow("role init lists an MCP server that is not a record")
  expect(() => parseRoleStreamLine(wireLine({ ...base, tools: "Read", mcpServers: [] }))).toThrow(
    "role stream field tools is not an array",
  )
})

test("an assistant record with a malformed content block or stop reason is refused", () => {
  expect(() =>
    parseRoleStreamLine(
      wireLine({
        type: "assistant",
        message: { id: "m", model: "x", stopReason: null, content: [1] },
      }),
    ),
  ).toThrow("role assistant content block is not a record")
  expect(() =>
    parseRoleStreamLine(
      wireLine({ type: "assistant", message: { id: "m", model: "x", stopReason: 3, content: [] } }),
    ),
  ).toThrow("role assistant stop_reason is neither a string nor null")
  expect(() =>
    parseRoleStreamLine(
      wireLine({
        type: "assistant",
        message: { id: "m", model: "x", stopReason: null, content: "hi" },
      }),
    ),
  ).toThrow("role assistant content is not an array")
})
