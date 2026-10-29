import { afterEach, describe, expect, test } from "bun:test"
import {
  encodedByteLength,
  MAX_PAYLOAD_BYTES,
  MAX_POLL_BYTES,
  MAX_POLL_ITEMS,
  MAX_SETTLED_IDS,
} from "../src/claude/bridgeProtocol.ts"
import {
  acked,
  closeQueues,
  FIRST_ID,
  HELD,
  LOOP,
  NONCE,
  NOTHING,
  newQueue,
  OUT_OF_RANGE_WAIT_MS,
  okOrThrow,
  SECOND_ID,
  seedItem,
  SHORT_WAIT_MS,
  UNISSUED_ID,
} from "./claudeBridgeHarness.ts"
import { within } from "./timing.ts"

afterEach(closeQueues)

/** Headroom left under MAX_PAYLOAD_BYTES for the envelope of a near-maximal payload. */
const TEXT_HEADROOM_BYTES = 64
/** Queued items, each near MAX_PAYLOAD_BYTES, so no two fit one poll reply. */
const OVERSIZED_ITEM_COUNT = 3

describe("poll", () => {
  test("refuses an out-of-range waitMs or an empty loopId with ok:false instead of clamping", async () => {
    const queue = newQueue()
    expect(await queue.poll({ waitMs: OUT_OF_RANGE_WAIT_MS, loopId: LOOP })).toMatchObject({
      reason: "invalid-arguments",
    })
    expect(await queue.poll({ waitMs: -1, loopId: LOOP })).toMatchObject({
      reason: "invalid-arguments",
    })
    expect(await queue.poll({ waitMs: 0, loopId: "" })).toMatchObject({
      reason: "invalid-arguments",
    })
  })

  test("returns empty at once for waitMs 0, and empty after a short hold when nothing is queued", async () => {
    const queue = newQueue()
    expect(await within(queue.poll({ waitMs: 0, loopId: LOOP }), "poll")).toEqual(NOTHING)
    expect(await within(queue.poll({ waitMs: SHORT_WAIT_MS, loopId: LOOP }), "held poll")).toEqual(
      NOTHING,
    )
  })

  test("a poll from a different loop supersedes the held poll, and a repeat of the held loop does not", async () => {
    const queue = newQueue()
    const first = queue.poll({ ...HELD, loopId: "loop-a" })
    expect(await within(queue.poll({ ...HELD, loopId: "loop-a" }), "repeat poll")).toEqual(NOTHING)
    const second = queue.poll({ waitMs: SHORT_WAIT_MS, loopId: "loop-b" })
    expect(await within(first, "superseded poll")).toEqual({ ...NOTHING, superseded: true })
    expect(await within(second, "superseding poll")).toEqual(NOTHING)
  })

  test("a close resolves a held poll with closed:true", async () => {
    const queue = newQueue()
    const held = queue.poll(HELD)
    await queue.close()
    expect(await within(held, "held poll")).toEqual({ ok: true, items: [], closed: true })
  })
})

describe("at-least-once delivery", () => {
  test("an unacked item is redelivered after a lost poll until its reply arrives", async () => {
    const queue = newQueue()
    seedItem(FIRST_ID, { phase: "done" })
    const first = okOrThrow(await within(queue.poll({ waitMs: 0, loopId: LOOP }), "first poll"), "poll")
    const lost = okOrThrow(await within(queue.poll({ waitMs: 0, loopId: LOOP }), "poll after loss"), "poll")
    expect(lost.items).toEqual(first.items)
    expect(queue.reply({ id: FIRST_ID, payload: { acked: true } })).toEqual(acked(FIRST_ID))
    expect(await within(queue.poll({ waitMs: 0, loopId: LOOP }), "poll")).toEqual(NOTHING)
  })

  test("every unacked item is returned together, in queue order", async () => {
    const queue = newQueue()
    seedItem(FIRST_ID, "a")
    seedItem(SECOND_ID, "b")
    const { items } = okOrThrow(await within(queue.poll({ waitMs: 0, loopId: LOOP }), "poll"), "poll")
    expect(items.map((item) => item.id)).toEqual([FIRST_ID, SECOND_ID])
    expect(items.map((item) => item.payload)).toEqual(["a", "b"])
  })

  test("a poll returns at most MAX_POLL_ITEMS items, and the rest stay queued", async () => {
    const queue = newQueue()
    for (let index = 1; index <= MAX_POLL_ITEMS + 1; index += 1) {
      seedItem(`${NONCE}-${index}`, index)
    }
    const { items } = okOrThrow(await within(queue.poll({ waitMs: 0, loopId: LOOP }), "poll"), "poll")
    expect(items).toHaveLength(MAX_POLL_ITEMS)
    expect(okOrThrow(queue.status([]), "status").queued).toBe(MAX_POLL_ITEMS + 1)
  })
})

describe("reply acknowledgements", () => {
  test("a repeat reply is already-acked", () => {
    const queue = newQueue()
    seedItem(FIRST_ID, null)
    expect(queue.reply({ id: FIRST_ID, payload: 1 })).toEqual(acked(FIRST_ID))
    expect(queue.reply({ id: FIRST_ID, payload: "again" })).toEqual({
      ok: true,
      id: FIRST_ID,
      status: "already-acked",
    })
  })

  test("settled ids are bounded: the oldest acked id falls back to unknown-id", () => {
    const queue = newQueue()
    const total = MAX_SETTLED_IDS + 1
    for (let index = 1; index <= total; index += 1) {
      seedItem(`${NONCE}-${index}`, index)
      expect(queue.reply({ id: `${NONCE}-${index}`, payload: index })).toMatchObject({
        status: "acked",
      })
    }
    expect(queue.reply({ id: `${NONCE}-${total}`, payload: 0 })).toMatchObject({
      status: "already-acked",
    })
    expect(queue.reply({ id: FIRST_ID, payload: 0 })).toMatchObject({ reason: "unknown-id" })
  })
})

describe("reply refusals", () => {
  test("an unissued id is unknown-id, and a malformed id is invalid-arguments", () => {
    const queue = newQueue()
    expect(queue.reply({ id: UNISSUED_ID, payload: null })).toMatchObject({ reason: "unknown-id" })
    expect(queue.reply({ id: "not an id", payload: null })).toMatchObject({
      reason: "invalid-arguments",
    })
  })

  test("an oversize or non-JSON reply is refused and keeps the item queued", () => {
    const queue = newQueue()
    seedItem(FIRST_ID, null)
    expect(queue.reply({ id: FIRST_ID, payload: "x".repeat(MAX_PAYLOAD_BYTES) })).toMatchObject({
      reason: "payload-too-large",
    })
    expect(queue.reply({ id: FIRST_ID, payload: undefined })).toMatchObject({
      reason: "invalid-arguments",
    })
    expect(okOrThrow(queue.status([]), "status").queued).toBe(1)
  })
})

describe("close", () => {
  test("close discards unacked items, and afterwards polls, replies and status show the closed state", async () => {
    const queue = newQueue()
    seedItem(FIRST_ID, null)
    await queue.close()
    expect(await queue.poll({ waitMs: 0, loopId: LOOP })).toEqual({
      ok: true,
      items: [],
      closed: true,
    })
    expect(queue.reply({ id: FIRST_ID, payload: null })).toMatchObject({ reason: "closed" })
    expect(queue.reply({ id: UNISSUED_ID, payload: null })).toMatchObject({ reason: "closed" })
    expect(queue.status([{ name: "stop", description: "stops" }])).toEqual({
      ok: true,
      queued: 0,
      closed: true,
      commands: [{ name: "stop", description: "stops" }],
    })
    await queue.close()
  })
})

test("a poll reply stays within MAX_POLL_BYTES, and an unacked item is redelivered before the next one", async () => {
  const queue = newQueue()
  const text = "x".repeat(MAX_PAYLOAD_BYTES - TEXT_HEADROOM_BYTES)
  for (let index = 1; index <= OVERSIZED_ITEM_COUNT; index += 1) {
    seedItem(`${NONCE}-${index}`, { index, text })
  }
  const first = await queue.poll({ waitMs: 0, loopId: LOOP })
  expect(encodedByteLength(first)).toBeLessThanOrEqual(MAX_POLL_BYTES)
  expect(okOrThrow(first, "poll").items.map((item) => item.id)).toEqual([FIRST_ID])
  queue.reply({ id: FIRST_ID, payload: null })
  expect(okOrThrow(await queue.poll({ waitMs: 0, loopId: LOOP }), "poll").items.map((item) => item.id)).toEqual([SECOND_ID])
})
