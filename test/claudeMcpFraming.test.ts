import { expect, test } from "bun:test"
import { Buffer } from "node:buffer"
import { Readable } from "node:stream"
import {
  createLineFramer,
  frameChunks,
  JSON_RPC_ERRORS,
  MAX_MCP_LINE_BYTES,
} from "../src/claude/mcpMessages.ts"
import { harness } from "./claudeMcpHarness.ts"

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
    expect.objectContaining({ kind: "oversize" }),
    { kind: "line", text: '{"ok":true}' },
  ])
})

test("framer reports an unterminated over-cap line as soon as it passes the cap and discards the rest", () => {
  const framer = createLineFramer()
  expect(framer.push("x".repeat(OVER_CAP_BY_ONE))).toEqual([
    expect.objectContaining({ kind: "oversize" }),
  ])
  expect(framer.push("y".repeat(DISCARDED_TAIL_UNITS))).toEqual([])
  expect(framer.push('y\n{"next":1}\n')).toEqual([{ kind: "line", text: '{"next":1}' }])
  expect(framer.end()).toEqual([])
})

test("framer refuses a complete line whose UTF-8 bytes exceed the cap even when its UTF-16 length does not", () => {
  const framer = createLineFramer()
  const text = "é".repeat(TWO_BYTE_UNITS)
  expect(text.length).toBeLessThan(MAX_MCP_LINE_BYTES)
  expect(Buffer.byteLength(text, "utf8")).toBeGreaterThan(MAX_MCP_LINE_BYTES)
  expect(framer.push(`${text}\n`)).toEqual([expect.objectContaining({ kind: "oversize" })])
})

test("protocol answers an oversize request with the id its kept prefix carries", async () => {
  const h = harness()
  const prefix = '{"jsonrpc":"2.0","id":"plan-9","method":"tools/call","params":{"name":"plan"'
  const reply = await h.protocol.handle({ kind: "oversize", prefix })
  expect(JSON.parse(reply ?? "null")).toEqual({
    jsonrpc: "2.0",
    id: "plan-9",
    error: {
      code: JSON_RPC_ERRORS.invalidRequest,
      message: `message exceeds ${MAX_MCP_LINE_BYTES} bytes`,
    },
  })
})

test("protocol answers an oversize line without a recoverable id with a null id", async () => {
  const h = harness()
  const reply = await h.protocol.handle({ kind: "oversize", prefix: "xxxx" })
  expect(JSON.parse(reply ?? "null").id).toBeNull()
})

test("protocol refuses a line over the cap in bytes even when it is handed over as a plain line", async () => {
  const h = harness()
  const text = `{"jsonrpc":"2.0","id":1,"method":"ping","params":"${"é".repeat(TWO_BYTE_UNITS)}"}`
  const reply = await h.protocol.handle({ kind: "line", text })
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

/** Splits a text into byte chunks the way a pipe delivers stdin. */
function byteChunks(text: string, size: number): Readable {
  const bytes = new TextEncoder().encode(text)
  const chunks: Uint8Array[] = []
  for (let offset = 0; offset < bytes.byteLength; offset += size) {
    chunks.push(bytes.subarray(offset, offset + size))
  }
  return Readable.from(chunks)
}

/** Bytes per chunk of the lone-CR case, small enough to split the line mid-character. */
const CR_CASE_CHUNK_BYTES = 5
/** Bytes per chunk the pipe delivers, the size stdin reads at. */
const PIPE_CHUNK_BYTES = 65_536

test("stdin chunks frame through the bounded framer: a lone CR stays inside its line", async () => {
  const h = harness()
  const replies: unknown[] = []
  for await (const line of frameChunks(
    byteChunks('{"jsonrpc":"2.0",\r"id":3,"method":"ping"}\n', CR_CASE_CHUNK_BYTES),
  )) {
    replies.push(await h.protocol.handle(line))
  }
  expect(replies.map((reply) => JSON.parse(reply as string))).toEqual([
    { jsonrpc: "2.0", id: 3, result: {} },
  ])
})

test("an over-cap request on stdin is answered with its own id, and the next request is served", async () => {
  const h = harness()
  const oversize = `{"jsonrpc":"2.0","id":"big","method":"tools/call","params":{"name":"echo","arguments":{"pad":"${"a".repeat(MAX_MCP_LINE_BYTES)}"}}}\n{"jsonrpc":"2.0","id":4,"method":"ping"}\n`
  const replies: unknown[] = []
  for await (const line of frameChunks(byteChunks(oversize, PIPE_CHUNK_BYTES))) {
    const reply = await h.protocol.handle(line)
    if (reply !== undefined) {
      replies.push(JSON.parse(reply))
    }
  }
  expect(replies).toEqual([
    {
      jsonrpc: "2.0",
      id: "big",
      error: {
        code: JSON_RPC_ERRORS.invalidRequest,
        message: `message exceeds ${MAX_MCP_LINE_BYTES} bytes`,
      },
    },
    { jsonrpc: "2.0", id: 4, result: {} },
  ])
  expect(h.calls).toEqual([])
})

test("a request with a bad jsonrpc member or no method is refused under its own id", async () => {
  const h = harness()
  expect(await h.send('{"jsonrpc":"1.0","id":9,"method":"ping"}')).toEqual({
    jsonrpc: "2.0",
    id: 9,
    error: { code: JSON_RPC_ERRORS.invalidRequest, message: 'jsonrpc must be "2.0"' },
  })
  expect(await h.send('{"jsonrpc":"2.0","id":"no-method"}')).toEqual({
    jsonrpc: "2.0",
    id: "no-method",
    error: { code: JSON_RPC_ERRORS.invalidRequest, message: "method is required" },
  })
  expect(h.calls).toEqual([])
})
