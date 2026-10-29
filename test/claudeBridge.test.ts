import { afterEach, describe, expect, test } from "bun:test"
import { parseHostPollArguments, parseHostReplyArguments } from "../src/claude/bridgeArguments.ts"
import {
  BRIDGE_POLL_WAIT_MS,
  encodedByteLength,
  isBridgeJson,
  MAX_BRIDGE_JSON_DEPTH,
} from "../src/claude/bridgeProtocol.ts"
import { createBridgeQueue } from "../src/claude/bridgeQueue.ts"
import { HOST_REQUEST_TIMEOUT_MS } from "../src/sessions.ts"
import {
  acked,
  closeQueues,
  created,
  FIRST_ID,
  FRACTIONAL_WAIT_MS,
  LOOP,
  NULL_JSON_BYTES,
  newQueue,
  OUT_OF_RANGE_WAIT_MS,
  OVERSIZE_ID_LENGTH,
  OVERSIZE_LOOP_ID_LENGTH,
  OVERSIZE_TOKEN_LENGTH,
  okOrThrow,
  QUOTED_E_ACUTE_BYTES,
  seedItem,
} from "./claudeBridgeHarness.ts"
import { BRIDGE_TEST_TOKEN } from "./claudeMcpHarness.ts"

afterEach(closeQueues)

describe("contract, constants and JSON guard", () => {
  test("the poll hold stays below the request timeout", () => {
    expect(BRIDGE_POLL_WAIT_MS).toBeLessThan(HOST_REQUEST_TIMEOUT_MS)
  })

  test("encodedByteLength counts UTF-8 bytes, and isBridgeJson refuses non-JSON and over-deep values", () => {
    expect(encodedByteLength("é")).toBe(QUOTED_E_ACUTE_BYTES)
    expect(encodedByteLength(null)).toBe(NULL_JSON_BYTES)
    expect(isBridgeJson({ a: [1, "two", null, true, { b: false }] })).toBe(true)
    const sparse: unknown[] = []
    sparse.length = 1
    for (const value of [undefined, Number.NaN, () => 1, new Date(0), [undefined], sparse]) {
      expect(isBridgeJson(value)).toBe(false)
    }
    let deep: unknown = null
    for (let level = 0; level <= MAX_BRIDGE_JSON_DEPTH; level += 1) {
      deep = [deep]
    }
    expect(isBridgeJson(deep)).toBe(false)
  })
})

describe("argument parsers fail closed", () => {
  test("host_poll accepts an exact in-range object and refuses out-of-range or non-numeric waitMs", () => {
    const valid = { loopId: LOOP, token: BRIDGE_TEST_TOKEN }
    expect(parseHostPollArguments({ ...valid, waitMs: 0 })).toEqual({ ...valid, waitMs: 0 })
    expect(parseHostPollArguments({ ...valid, waitMs: BRIDGE_POLL_WAIT_MS })).toMatchObject({
      waitMs: BRIDGE_POLL_WAIT_MS,
    })
    for (const waitMs of [-1, OUT_OF_RANGE_WAIT_MS, FRACTIONAL_WAIT_MS, "5", Number.NaN, null]) {
      expect(parseHostPollArguments({ ...valid, waitMs })).toEqual({ refusal: "invalid-arguments" })
    }
  })

  test("host_poll refuses non-objects, extra or missing keys, a bad loopId and a bad credential", () => {
    const valid = { waitMs: 0, loopId: LOOP, token: BRIDGE_TEST_TOKEN }
    expect(parseHostPollArguments("poll")).toEqual({ refusal: "invalid-arguments" })
    expect(parseHostPollArguments({ ...valid, extra: 1 })).toEqual({ refusal: "invalid-arguments" })
    expect(parseHostPollArguments({ waitMs: 0, loopId: LOOP })).toEqual({
      refusal: "invalid-arguments",
    })
    expect(parseHostPollArguments({ ...valid, loopId: "" })).toEqual({
      refusal: "invalid-arguments",
    })
    expect(
      parseHostPollArguments({ ...valid, loopId: "x".repeat(OVERSIZE_LOOP_ID_LENGTH) }),
    ).toEqual({
      refusal: "invalid-arguments",
    })
    expect(parseHostPollArguments({ ...valid, token: "" })).toEqual({ refusal: "unauthorized" })
    expect(parseHostPollArguments({ ...valid, token: "t".repeat(OVERSIZE_TOKEN_LENGTH) })).toEqual({
      refusal: "unauthorized",
    })
  })

  test("host_reply accepts a well-formed id and JSON payload, and refuses malformed input", () => {
    const valid = { id: "abc-1", payload: null, token: BRIDGE_TEST_TOKEN }
    expect(parseHostReplyArguments({ ...valid, payload: { ok: true } })).toEqual({
      id: "abc-1",
      payload: { ok: true },
      token: BRIDGE_TEST_TOKEN,
    })
    const badIds = [
      "abc",
      "abc-0",
      "abc-01x",
      "a b-1",
      false,
      `${"x".repeat(OVERSIZE_ID_LENGTH)}-1`,
    ]
    for (const id of badIds) {
      expect(parseHostReplyArguments({ ...valid, id })).toEqual({ refusal: "invalid-arguments" })
    }
    expect(parseHostReplyArguments({ ...valid, payload: undefined })).toEqual({
      refusal: "invalid-arguments",
    })
    expect(parseHostReplyArguments({ id: "abc-1", token: BRIDGE_TEST_TOKEN })).toEqual({
      refusal: "invalid-arguments",
    })
    expect(parseHostReplyArguments({ ...valid, token: "" })).toEqual({ refusal: "unauthorized" })
  })
})

describe("queue lifecycle", () => {
  test("a queue created after its predecessor closed accepts polls and replies", async () => {
    const predecessor = newQueue()
    await predecessor.close()
    const successor = newQueue()
    expect(successor.status([])).toMatchObject({ ok: true, closed: false, queued: 0 })
    seedItem(FIRST_ID, { text: "after the predecessor" })
    const { items } = okOrThrow(await successor.poll({ waitMs: 0, loopId: LOOP }), "poll")
    expect(items).toEqual([{ id: FIRST_ID, payload: { text: "after the predecessor" } }])
    expect(successor.reply({ id: FIRST_ID, payload: null })).toEqual(acked(FIRST_ID))
  })

  test("two queue handles share one registry state", async () => {
    const writer = newQueue()
    const reader = createBridgeQueue()
    created.push(reader)
    seedItem(FIRST_ID, "shared")
    const { items } = okOrThrow(await reader.poll({ waitMs: 0, loopId: LOOP }), "poll")
    expect(items.map((item) => item.id)).toEqual([FIRST_ID])
    expect(writer.status([]).ok).toBe(true)
  })
})
