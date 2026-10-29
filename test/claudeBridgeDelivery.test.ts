import { afterEach, describe, expect, test } from "bun:test"
import {
  encodedByteLength,
  MAX_PAYLOAD_BYTES,
  MAX_POLL_BYTES,
  MAX_SETTLED_IDS,
} from "../src/claude/bridgeProtocol.ts"
import { createBridgeQueue } from "../src/claude/bridgeQueue.ts"
import {
  AWAIT_MS,
  acked,
  CLOSED_OUTCOME,
  closeQueues,
  created,
  FIRST_ID,
  HELD,
  host,
  LOOP,
  NONCE,
  NOTHING,
  newQueue,
  OUT_OF_RANGE_WAIT_MS,
  okOrThrow,
  QUEUE_KEY,
  SECOND_ID,
  SHORT_WAIT_MS,
  settleTo,
  TINY_TIMEOUT_MS,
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

  test("a held poll wakes with the item when one is enqueued", async () => {
    const queue = newQueue()
    const held = queue.poll(HELD)
    const reply = queue.enqueue("notice", { text: "hi" })
    const { items } = okOrThrow(await within(held, "held poll"), "poll")
    expect(items[0]).toMatchObject({ kind: "notice", payload: { text: "hi" } })
    queue.reply({ id: FIRST_ID, payload: "seen" })
    expect(await reply).toBe("seen")
  })

  test("a newer poll supersedes the held poll, whichever loop sent it", async () => {
    const queue = newQueue()
    const first = queue.poll({ ...HELD, loopId: "loop-a" })
    const second = queue.poll({ ...HELD, loopId: "loop-b" })
    expect(await within(first, "superseded poll")).toEqual({ ...NOTHING, superseded: true })
    const reply = queue.enqueue("notice", null)
    expect(await within(second, "superseding poll")).toMatchObject({ ok: true, closed: false })
    queue.reply({ id: FIRST_ID, payload: null })
    expect(await reply).toBeNull()
    const held = queue.poll({ ...HELD, loopId: "loop-b" })
    expect(await within(queue.poll({ ...HELD, loopId: "loop-b" }), "repeat poll")).toEqual(NOTHING)
    await queue.close()
    expect(await within(held, "held poll")).toEqual({ ok: true, items: [], closed: true })
  })

  test("a repeat of the held poll's loop answers at once and leaves the held poll in place", async () => {
    const queue = newQueue()
    const held = queue.poll({ ...HELD, loopId: "loop-a" })
    expect(await within(queue.poll({ ...HELD, loopId: "loop-a" }), "repeat poll")).toEqual(NOTHING)
    const reply = queue.enqueue("notice", "still delivered")
    expect(await within(held, "held poll")).toMatchObject({ items: [{ payload: "still delivered" }] })
    queue.reply({ id: FIRST_ID, payload: null })
    expect(await reply).toBeNull()
  })
})

describe("at-least-once delivery", () => {
  test("an unacked item is redelivered after a lost poll until its reply arrives", async () => {
    const queue = newQueue()
    const reply = queue.enqueue("report", { phase: "done" })
    const first = okOrThrow(
      await within(queue.poll({ waitMs: 0, loopId: LOOP }), "first poll"),
      "poll",
    )
    const lost = okOrThrow(
      await within(queue.poll({ waitMs: SHORT_WAIT_MS, loopId: LOOP }), "poll after loss"),
      "poll",
    )
    expect(lost.items.map((item) => item.id)).toEqual(first.items.map((item) => item.id))
    expect(queue.reply({ id: FIRST_ID, payload: { acked: true } })).toEqual(acked(FIRST_ID))
    expect(await reply).toEqual({ acked: true })
    expect(await within(queue.poll({ waitMs: 0, loopId: LOOP }), "poll")).toEqual(NOTHING)
  })

  test("every unacked item is returned together, in queue order", async () => {
    const queue = newQueue()
    queue.enqueue("report", "a").catch(() => undefined)
    queue.enqueue("notice", "b").catch(() => undefined)
    const { items } = okOrThrow(
      await within(queue.poll({ waitMs: 0, loopId: LOOP }), "poll"),
      "poll",
    )
    expect(items.map((item) => item.id)).toEqual([FIRST_ID, SECOND_ID])
    expect(items.map((item) => item.payload)).toEqual(["a", "b"])
  })
})

describe("reply acknowledgements", () => {
  test("a repeat reply is already-acked", async () => {
    const queue = newQueue()
    const reply = queue.enqueue("notice", null)
    await within(queue.poll({ waitMs: 0, loopId: LOOP }), "poll")
    expect(queue.reply({ id: FIRST_ID, payload: 1 })).toEqual(acked(FIRST_ID))
    expect(queue.reply({ id: FIRST_ID, payload: "again" })).toEqual({
      ok: true,
      id: FIRST_ID,
      status: "already-acked",
    })
    expect(await reply).toBe(1)
  })

  test("settled ids are bounded: the oldest acked id falls back to unknown-id", () => {
    const queue = newQueue()
    const total = MAX_SETTLED_IDS + 1
    for (let index = 1; index <= total; index += 1) {
      queue.enqueue("notice", index).catch(() => undefined)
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
})

describe("reply refusals for malformed replies", () => {
  test("an oversize or non-JSON reply is refused and keeps the item queued", () => {
    const queue = newQueue()
    queue.enqueue("report", null).catch(() => undefined)
    expect(queue.reply({ id: FIRST_ID, payload: "x".repeat(MAX_PAYLOAD_BYTES) })).toMatchObject({
      reason: "payload-too-large",
    })
    expect(queue.reply({ id: FIRST_ID, payload: undefined })).toMatchObject({
      reason: "invalid-arguments",
    })
    expect(okOrThrow(queue.status([]), "status").queued).toBe(1)
  })

  test("a timed-out request is cancelled, and its late reply is refused as cancelled", async () => {
    const queue = newQueue({ timeoutMs: TINY_TIMEOUT_MS })
    const enqueued = settleTo(
      queue.enqueue("report", null),
      () => "resolved",
      (error) => String(error),
    )
    const { items } = okOrThrow(
      await within(queue.poll({ waitMs: 0, loopId: LOOP }), "poll"),
      "poll",
    )
    expect(items[0]?.id).toBe(FIRST_ID)
    expect(await within(enqueued, "enqueue", AWAIT_MS)).toBe(
      `Error: host request report timed out after ${TINY_TIMEOUT_MS} ms`,
    )
    expect(queue.reply({ id: FIRST_ID, payload: null })).toMatchObject({ reason: "cancelled" })
    expect(await within(queue.poll({ waitMs: 0, loopId: LOOP }), "poll")).toEqual(NOTHING)
  })

  test("a timed-out coalesced enqueuer leaves the item queued for the enqueuer still waiting", async () => {
    // Both enqueuers share one item; the earlier deadline expires first. The handler runs in the
    // microtask after that timer, before the later enqueuer's timer can fire.
    const queue = newQueue({ timeoutMs: SHORT_WAIT_MS })
    let queuedWhenEarlyExpired = -1
    const early = settleTo(
      queue.enqueue("ui.refresh", null),
      () => "resolved",
      (error) => String(error),
    ).then((outcome) => {
      queuedWhenEarlyExpired = okOrThrow(queue.status([]), "status").queued
      return outcome
    })
    const late = settleTo(
      queue.enqueue("ui.refresh", null),
      () => "resolved",
      (error) => String(error),
    )
    expect(await within(early, "early enqueue", AWAIT_MS)).toContain("timed out")
    expect(queuedWhenEarlyExpired).toBe(1)
    expect(await within(late, "late enqueue", AWAIT_MS)).toContain("timed out")
    expect(queue.reply({ id: FIRST_ID, payload: null })).toMatchObject({ reason: "cancelled" })
  })
})

describe("close", () => {
  test("close resolves the held poll with closed:true", async () => {
    const queue = newQueue()
    const held = queue.poll(HELD)
    await queue.close()
    expect(await within(held, "held poll")).toEqual({ ok: true, items: [], closed: true })
  })

  test("close rejects unacked enqueues, and afterwards polls, replies and status show the closed state", async () => {
    const queue = newQueue()
    const pending = settleTo(
      queue.enqueue("report", null),
      () => "resolved",
      (error) => String(error),
    )
    await queue.close()
    expect(await within(pending, "pending enqueue", AWAIT_MS)).toBe(CLOSED_OUTCOME)
    expect(await queue.poll({ waitMs: 0, loopId: LOOP })).toEqual({
      ok: true,
      items: [],
      closed: true,
    })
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

describe("shared state and nonce", () => {
  test("two queue handles share one registry state, and only the first nonce is used", async () => {
    const writer = newQueue()
    const reader = createBridgeQueue(() => "othernonce")
    created.push(reader)
    writer.enqueue("notice", "shared").catch(() => undefined)
    const { items } = okOrThrow(
      await within(reader.poll({ waitMs: 0, loopId: LOOP }), "poll"),
      "poll",
    )
    expect(items.map((item) => item.id)).toEqual([FIRST_ID])
  })

  test("a boot nonce that cannot form a queue id is refused and nothing is stored", () => {
    expect(() => createBridgeQueue(() => "bad nonce")).toThrow("bridge boot nonce")
    expect(host[QUEUE_KEY]).toBeUndefined()
  })
})

test("a poll reply stays within MAX_POLL_BYTES, and an unacked item is redelivered before the next one", async () => {
  const queue = newQueue()
  const text = "x".repeat(MAX_PAYLOAD_BYTES - TEXT_HEADROOM_BYTES)
  const outcomes = Array.from({ length: OVERSIZED_ITEM_COUNT }, (_, index) =>
    settleTo(
      queue.enqueue("report", { index, text }),
      () => "resolved",
      (error) => String(error),
    ),
  )
  const polledIds = async () =>
    okOrThrow(await queue.poll({ waitMs: 0, loopId: LOOP }), "poll").items.map((item) => item.id)
  expect(encodedByteLength(await queue.poll({ waitMs: 0, loopId: LOOP }))).toBeLessThanOrEqual(
    MAX_POLL_BYTES,
  )
  expect(await polledIds()).toEqual([FIRST_ID])
  await queue.reply({ id: FIRST_ID, payload: null })
  expect(await polledIds()).toEqual([SECOND_ID])
  expect(outcomes).toHaveLength(OVERSIZED_ITEM_COUNT)
})
