import { afterEach, describe, expect, test } from "bun:test"
import { parseHostPollArguments, parseHostReplyArguments } from "../src/claude/bridgeArguments.ts"
import {
  BRIDGE_POLL_WAIT_MS,
  encodedByteLength,
  isBridgeJson,
  MAX_BRIDGE_JSON_DEPTH,
  MAX_PAYLOAD_BYTES,
  MAX_QUEUE_LENGTH,
} from "../src/claude/bridgeProtocol.ts"
import { createBridgeQueue } from "../src/claude/bridgeQueue.ts"
import type { CreateBridgeQueue } from "../src/claude/contract.ts"
import { HOST_REQUEST_TIMEOUT_MS } from "../src/sessions.ts"
import {
  acked,
  CLOSED_OUTCOME,
  closeQueues,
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
  settleTo,
} from "./claudeBridgeHarness.ts"
import { BRIDGE_TEST_TOKEN } from "./claudeMcpHarness.ts"
import { within } from "./timing.ts"

afterEach(closeQueues)

describe("contract, constants and JSON guard", () => {
  test("createBridgeQueue satisfies the shared contract and the poll hold stays below the timeout", () => {
    const factory: CreateBridgeQueue = createBridgeQueue
    expect(typeof factory).toBe("function")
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

describe("enqueue refusals happen before any mutation", () => {
  test("unknown kind, non-JSON and oversize payloads are refused and leave the queue unchanged", async () => {
    const queue = newQueue()
    await expect(queue.enqueue("bogus" as never, null)).rejects.toThrow("refused: unknown-kind")
    await expect(queue.enqueue("report", undefined)).rejects.toThrow("refused: invalid-arguments")
    await expect(queue.enqueue("notice", "x".repeat(MAX_PAYLOAD_BYTES))).rejects.toThrow(
      "refused: payload-too-large",
    )
    expect(queue.status([])).toEqual({ ok: true, queued: 0, closed: false, commands: [] })
  })

  test("a full queue refuses as queue-full, and enqueue after close is refused as closed", async () => {
    const queue = newQueue()
    const pending: Promise<string>[] = []
    for (let index = 0; index < MAX_QUEUE_LENGTH; index += 1) {
      pending.push(
        settleTo(
          queue.enqueue("report", { index }),
          () => "resolved",
          (error) => String(error),
        ),
      )
    }
    await expect(queue.enqueue("report", { index: MAX_QUEUE_LENGTH })).rejects.toThrow(
      "refused: queue-full",
    )
    expect(okOrThrow(queue.status([]), "status").queued).toBe(MAX_QUEUE_LENGTH)
    await queue.close()
    expect(await Promise.all(pending)).toEqual(pending.map(() => CLOSED_OUTCOME))
    await expect(queue.enqueue("notice", null)).rejects.toThrow("refused: closed")
  })
})

describe("coalesced ui.refresh", () => {
  test("a second ui.refresh shares the first item, and a coalesced refresh takes no queue slot", async () => {
    const queue = newQueue()
    const first = queue.enqueue("ui.refresh", "first")
    const second = queue.enqueue("ui.refresh", "second")
    expect(okOrThrow(queue.status([]), "status").queued).toBe(1)
    const { items } = okOrThrow(
      await within(queue.poll({ waitMs: 0, loopId: LOOP }), "poll"),
      "poll",
    )
    expect(items[0]?.payload).toBe("second")
    expect(queue.reply({ id: FIRST_ID, payload: "refreshed" })).toEqual(acked(FIRST_ID))
    expect([await first, await second]).toEqual(["refreshed", "refreshed"])
  })
})

describe("coalesced ui.refresh after delivery", () => {
  test("a ui.refresh arriving after its item was delivered gets its own item, so its payload is delivered", async () => {
    const queue = newQueue()
    const first = queue.enqueue("ui.refresh", { n: 1 })
    const firstPoll = okOrThrow(
      await within(queue.poll({ waitMs: 0, loopId: LOOP }), "poll"),
      "poll",
    )
    expect(firstPoll.items.map((item) => item.payload)).toEqual([{ n: 1 }])
    const second = queue.enqueue("ui.refresh", { n: 2 })
    expect(okOrThrow(queue.status([]), "status").queued).toBe(2)
    const { items } = okOrThrow(
      await within(queue.poll({ waitMs: 0, loopId: LOOP }), "poll"),
      "poll",
    )
    expect(items.map((item) => item.payload)).toEqual([{ n: 1 }, { n: 2 }])
    const [, late] = items
    expect(queue.reply({ id: FIRST_ID, payload: "one" })).toEqual(acked(FIRST_ID))
    expect(queue.reply({ id: late?.id ?? "", payload: "two" })).toEqual(acked(late?.id ?? ""))
    expect([await first, await second]).toEqual(["one", "two"])
  })

  test("a coalesced ui.refresh does not consume a slot of a full queue", async () => {
    const queue = newQueue()
    const pending: Promise<string>[] = [
      settleTo(
        queue.enqueue("ui.refresh", null),
        () => "resolved",
        (error) => String(error),
      ),
    ]
    for (let index = 1; index < MAX_QUEUE_LENGTH; index += 1) {
      pending.push(
        settleTo(
          queue.enqueue("report", { index }),
          () => "resolved",
          (error) => String(error),
        ),
      )
    }
    pending.push(
      settleTo(
        queue.enqueue("ui.refresh", null),
        () => "resolved",
        (error) => String(error),
      ),
    )
    expect(okOrThrow(queue.status([]), "status").queued).toBe(MAX_QUEUE_LENGTH)
    await queue.close()
    expect(await Promise.all(pending)).toEqual(pending.map(() => CLOSED_OUTCOME))
  })
})

test("a queue created after its predecessor closed accepts polls and enqueues", async () => {
  const predecessor = newQueue()
  await predecessor.close()
  const successor = newQueue()
  expect(successor.status([])).toMatchObject({ ok: true, closed: false, queued: 0 })
  const enqueued = successor.enqueue("notice", { text: "after the predecessor" })
  const result = await successor.poll({ waitMs: 0, loopId: LOOP })
  expect(result).toMatchObject({ ok: true, closed: false, items: [{ kind: "notice" }] })
  const [item] = okOrThrow(result, "poll").items
  expect(successor.reply({ id: item?.id ?? "", payload: null })).toMatchObject({ ok: true })
  await expect(enqueued).resolves.toBeNull()
})
