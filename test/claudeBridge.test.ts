import { afterEach, describe, expect, test } from "bun:test"
import {
  parseHostCommandArguments,
  parseHostPollArguments,
  parseHostReplyArguments,
} from "../src/claude/bridgeArguments.ts"
import { encodedByteLength, isBridgeJson } from "../src/claude/bridgeGuards.ts"
import {
  BRIDGE_POLL_WAIT_MS,
  MAX_BRIDGE_JSON_DEPTH,
  MAX_PAYLOAD_BYTES,
} from "../src/claude/bridgeProtocol.ts"
import { createBridgeQueue } from "../src/claude/bridgeQueue.ts"
import { CONFIG_COMMAND_NAME } from "../src/commandText.ts"
import { HOST_REQUEST_TIMEOUT_MS } from "../src/sessions.ts"
import {
  AWAIT_MS,
  acked,
  closeQueues,
  created,
  FIRST_ID,
  FRACTIONAL_WAIT_MS,
  HELD,
  LOOP,
  NOTHING,
  NULL_JSON_BYTES,
  newQueue,
  OUT_OF_RANGE_WAIT_MS,
  OVERSIZE_ID_LENGTH,
  OVERSIZE_LOOP_ID_LENGTH,
  okOrThrow,
  QUOTED_E_ACUTE_BYTES,
  queueClosed,
  queuedCount,
  seedItem,
  UNCANCELLED,
} from "./claudeBridgeQueueHarness.ts"
import { BRIDGE_TEST_TOKEN } from "./claudeMcpHarness.ts"
import { within } from "./timing.ts"

afterEach(closeQueues)

/** Timer slack a hold may finish early by, since timers can fire a few milliseconds before their delay. */
const HOLD_TIMER_SLACK_MS = 10
/** Longest a held poll may overrun its hold before the test reports the timer as broken. */
const HOLD_OVERRUN_BUDGET_MS = 1000

describe("contract, constants and JSON guard", () => {
  test("the poll hold stays below the request timeout", () => {
    expect(BRIDGE_POLL_WAIT_MS).toBeLessThan(HOST_REQUEST_TIMEOUT_MS)
  })

  test("a held poll with nothing queued ends after the shipped hold, which bounds how long session exit waits on it", async () => {
    const queue = newQueue()
    const started = performance.now()
    expect(await within(queue.poll(HELD, UNCANCELLED), "held poll", AWAIT_MS)).toEqual(NOTHING)
    const elapsed = performance.now() - started
    expect(elapsed).toBeGreaterThanOrEqual(BRIDGE_POLL_WAIT_MS - HOLD_TIMER_SLACK_MS)
    expect(elapsed).toBeLessThan(BRIDGE_POLL_WAIT_MS + HOLD_OVERRUN_BUDGET_MS)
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
    expect(parseHostPollArguments({ ...valid, waitMs: 0 })).toEqual({ loopId: LOOP, waitMs: 0 })
    expect(parseHostPollArguments({ ...valid, waitMs: BRIDGE_POLL_WAIT_MS })).toMatchObject({
      waitMs: BRIDGE_POLL_WAIT_MS,
    })
    for (const waitMs of [-1, OUT_OF_RANGE_WAIT_MS, FRACTIONAL_WAIT_MS, "5", Number.NaN, null]) {
      expect(parseHostPollArguments({ ...valid, waitMs })).toEqual({ refusal: "invalid-arguments" })
    }
  })

  test("host_poll refuses non-objects, extra or missing keys, and a bad loopId", () => {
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
  })

  test("host_reply accepts a well-formed id and JSON payload, and refuses malformed input", () => {
    const valid = { id: "abc-1", payload: null, token: BRIDGE_TEST_TOKEN }
    expect(parseHostReplyArguments({ ...valid, payload: { ok: true } })).toEqual({
      id: "abc-1",
      payload: { ok: true },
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
    expect(parseHostReplyArguments({ ...valid, payload: "x".repeat(MAX_PAYLOAD_BYTES) })).toEqual({
      refusal: "payload-too-large",
    })
  })
})

describe("host_command argument text has no length limit", () => {
  test("an argument text longer than a whole bridge payload is parsed whole", () => {
    const args = "x".repeat(MAX_PAYLOAD_BYTES)
    expect(
      parseHostCommandArguments({ name: CONFIG_COMMAND_NAME, args, token: BRIDGE_TEST_TOKEN }),
    ).toEqual({ name: CONFIG_COMMAND_NAME, args })
  })
})

describe("host_command refusals name the command and the cause", () => {
  test("a refused host_command carries its message, naming the command and the cause", () => {
    const valid = { name: CONFIG_COMMAND_NAME, args: "", token: BRIDGE_TEST_TOKEN }
    expect(parseHostCommandArguments({ ...valid, args: 5 })).toEqual({
      refusal: "invalid-arguments",
      message: `refused: /${CONFIG_COMMAND_NAME} arguments are invalid; nothing ran`,
    })
  })
})

describe("queue lifecycle", () => {
  test("a queue created after its predecessor closed accepts polls and replies", async () => {
    const predecessor = newQueue()
    await predecessor.close()
    const successor = newQueue()
    expect({ queued: queuedCount(), closed: queueClosed() }).toEqual({ queued: 0, closed: false })
    seedItem(FIRST_ID, { text: "after the predecessor" })
    const { items } = okOrThrow(
      await successor.poll({ waitMs: 0, loopId: LOOP }, UNCANCELLED),
      "poll",
    )
    expect(items).toEqual([{ id: FIRST_ID, payload: { text: "after the predecessor" } }])
    expect(successor.reply({ id: FIRST_ID, payload: null })).toEqual(acked(FIRST_ID))
  })

  test("a cancelled held poll answers at once, and the same loop's next poll holds again", async () => {
    const queue = newQueue()
    const cancel = new AbortController()
    const held = queue.poll(HELD, cancel.signal)
    cancel.abort()
    expect(await within(held, "cancelled poll", AWAIT_MS)).toEqual(NOTHING)
    const HoldMs = 100
    const started = performance.now()
    expect(
      await within(
        queue.poll({ waitMs: HoldMs, loopId: LOOP }, new AbortController().signal),
        "next poll",
        AWAIT_MS,
      ),
    ).toEqual(NOTHING)
    expect(performance.now() - started).toBeGreaterThanOrEqual(HoldMs - HOLD_TIMER_SLACK_MS)
  })

  test("two queue handles share one registry state", async () => {
    const writer = newQueue()
    const reader = createBridgeQueue()
    created.push(reader)
    seedItem(FIRST_ID, "shared")
    const { items } = okOrThrow(await reader.poll({ waitMs: 0, loopId: LOOP }, UNCANCELLED), "poll")
    expect(items.map((item) => item.id)).toEqual([FIRST_ID])
    expect(writer.reply({ id: FIRST_ID, payload: null })).toEqual(acked(FIRST_ID))
  })
})
