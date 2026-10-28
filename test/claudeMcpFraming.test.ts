import { expect, test } from "bun:test"
import { Buffer } from "node:buffer"
import { createLineFramer, JSON_RPC_ERRORS, MAX_MCP_LINE_BYTES } from "../src/claude/mcpMessages.ts"
import { harness, signal } from "./claudeMcpHarness.ts"

/** Count of "é": each is one UTF-16 unit but two UTF-8 bytes, so the line passes the unit check and fails the byte cap. */
const TWO_BYTE_UNITS = 600_000
/** Units of an over-cap line delivered in the first chunk, before its newline arrives. */
const FIRST_CHUNK_UNITS = 600_000
/** Length of an ASCII line exactly one unit past the cap. */
const OVER_CAP_BY_ONE = MAX_MCP_LINE_BYTES + 1
/** Units fed after the cap is passed, all of which the framer must discard. */
const DISCARDED_TAIL_UNITS = 1000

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
