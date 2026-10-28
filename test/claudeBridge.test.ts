import { afterEach, describe, expect, test } from "bun:test"
import {
  BRIDGE_POLL_WAIT_MS,
  isBridgeJson,
  MAX_BRIDGE_JSON_DEPTH,
  MAX_BRIDGE_TOKEN_LENGTH,
  MAX_LOOP_ID_LENGTH,
  MAX_PAYLOAD_BYTES,
  MAX_QUEUE_LENGTH,
  MAX_SETTLED_IDS,
  parseHostPollArguments,
  parseHostReplyArguments,
  payloadByteLength,
} from "../src/claude/bridgeProtocol.ts"
import { createBridgeQueue } from "../src/claude/bridgeQueue.ts"
import type { BridgeQueue, CreateBridgeQueue } from "../src/claude/contract.ts"
import { HOST_REQUEST_TIMEOUT_MS } from "../src/sessions.ts"
import { within } from "./timing.ts"

const QUEUE_KEY = Symbol.for("opencode-makina.claude-bridge-queue")
const host = globalThis as typeof globalThis & Record<symbol, unknown>
const NONCE = "testnonce"
const LOOP = "loop"
const TOKEN = "t"
const FIRST_ID = `${NONCE}-1`
const SECOND_ID = `${NONCE}-2`
const UNISSUED_ID = `${NONCE}-999`
const HELD = { waitMs: BRIDGE_POLL_WAIT_MS, loopId: LOOP }
const NOTHING = { ok: true, items: [], closed: false }
const CLOSED_OUTCOME = "Error: refused: closed"
/** A hold that expires on its own, well under the suite's await bound. */
const SHORT_WAIT_MS = 10
const TINY_TIMEOUT_MS = 5
/** Bound on any promise the suite awaits, so a hung queue fails instead of stalling. */
const AWAIT_MS = 2000
/** `"é"` is four UTF-8 bytes of JSON text. */
const QUOTED_E_ACUTE_BYTES = 4
const NULL_JSON_BYTES = 4
const FRACTIONAL_WAIT_MS = 1.5
const OVERSIZE_ID_LENGTH = 70
const OVERSIZE_LOOP_ID_LENGTH = MAX_LOOP_ID_LENGTH + 1
const OVERSIZE_TOKEN_LENGTH = MAX_BRIDGE_TOKEN_LENGTH + 1
const OUT_OF_RANGE_WAIT_MS = BRIDGE_POLL_WAIT_MS + 1

const created: BridgeQueue[] = []

function newQueue(options?: { readonly timeoutMs?: number }): BridgeQueue {
  const queue = createBridgeQueue(() => NONCE, options)
  created.push(queue)
  return queue
}

/** Unwraps a poll result, failing the test when the poll was refused. */
function polled(result: Awaited<ReturnType<BridgeQueue["poll"]>>) {
  if (!result.ok) {
    throw new Error(`poll refused: ${result.reason}`)
  }
  return result
}

/** Reduces an enqueue to its outcome text at once, so a rejection is handled when it happens. */
function outcomeOf(promise: Promise<unknown>): Promise<string> {
  return promise.then(
    () => "resolved",
    (error: unknown) => String(error),
  )
}

/** The acknowledgement a first reply to `id` returns. */
const acked = (id: string) => ({ ok: true, id, status: "acked" })

afterEach(async () => {
  await Promise.all(created.splice(0).map((queue) => queue.close()))
  delete host[QUEUE_KEY]
})

describe("contract, constants and JSON guard", () => {
  test("createBridgeQueue satisfies the shared contract and the poll hold stays below the timeout", () => {
    const factory: CreateBridgeQueue = createBridgeQueue
    expect(typeof factory).toBe("function")
    expect(BRIDGE_POLL_WAIT_MS).toBeLessThan(HOST_REQUEST_TIMEOUT_MS)
  })

  test("payloadByteLength counts UTF-8 bytes, and isBridgeJson refuses non-JSON and over-deep values", () => {
    expect(payloadByteLength("é")).toBe(QUOTED_E_ACUTE_BYTES)
    expect(payloadByteLength(null)).toBe(NULL_JSON_BYTES)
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
    const valid = { loopId: LOOP, token: TOKEN }
    expect(parseHostPollArguments({ ...valid, waitMs: 0 })).toEqual({ ...valid, waitMs: 0 })
    expect(parseHostPollArguments({ ...valid, waitMs: BRIDGE_POLL_WAIT_MS })).toMatchObject({
      waitMs: BRIDGE_POLL_WAIT_MS,
    })
    for (const waitMs of [-1, OUT_OF_RANGE_WAIT_MS, FRACTIONAL_WAIT_MS, "5", Number.NaN, null]) {
      expect(parseHostPollArguments({ ...valid, waitMs })).toEqual({ refusal: "invalid-arguments" })
    }
  })

  test("host_poll refuses non-objects, extra or missing keys, a bad loopId and a bad credential", () => {
    const valid = { waitMs: 0, loopId: LOOP, token: TOKEN }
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
    const valid = { id: "abc-1", payload: null, token: TOKEN }
    expect(parseHostReplyArguments({ ...valid, payload: { ok: true } })).toEqual({
      id: "abc-1",
      payload: { ok: true },
      token: TOKEN,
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
    expect(parseHostReplyArguments({ id: "abc-1", token: TOKEN })).toEqual({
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
      pending.push(outcomeOf(queue.enqueue("report", { index })))
    }
    await expect(queue.enqueue("report", { index: MAX_QUEUE_LENGTH })).rejects.toThrow(
      "refused: queue-full",
    )
    expect(queue.status([]).queued).toBe(MAX_QUEUE_LENGTH)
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
    expect(queue.status([]).queued).toBe(1)
    const { items } = polled(await within(queue.poll({ waitMs: 0, loopId: LOOP }), "poll"))
    expect(items[0]?.payload).toBe("second")
    expect(queue.reply({ id: FIRST_ID, payload: "refreshed" })).toEqual(acked(FIRST_ID))
    expect([await first, await second]).toEqual(["refreshed", "refreshed"])
  })

  test("a coalesced ui.refresh does not consume a slot of a full queue", async () => {
    const queue = newQueue()
    const pending: Promise<string>[] = [outcomeOf(queue.enqueue("ui.refresh", null))]
    for (let index = 1; index < MAX_QUEUE_LENGTH; index += 1) {
      pending.push(outcomeOf(queue.enqueue("report", { index })))
    }
    pending.push(outcomeOf(queue.enqueue("ui.refresh", null)))
    expect(queue.status([]).queued).toBe(MAX_QUEUE_LENGTH)
    await queue.close()
    expect(await Promise.all(pending)).toEqual(pending.map(() => CLOSED_OUTCOME))
  })
})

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
    const { items } = polled(await within(held, "held poll"))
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
    const repeat = queue.poll({ ...HELD, loopId: "loop-b" })
    const repeated = queue.poll({ ...HELD, loopId: "loop-b" })
    expect(await within(repeat, "repeat poll")).toMatchObject({ superseded: true })
    await queue.close()
    expect(await within(repeated, "repeated poll")).toEqual({ ok: true, items: [], closed: true })
  })
})

describe("at-least-once delivery", () => {
  test("an unacked item is redelivered after a lost poll until its reply arrives", async () => {
    const queue = newQueue()
    const reply = queue.enqueue("report", { phase: "done" })
    const first = polled(await within(queue.poll({ waitMs: 0, loopId: LOOP }), "first poll"))
    const lost = polled(
      await within(queue.poll({ waitMs: SHORT_WAIT_MS, loopId: LOOP }), "poll after loss"),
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
    const { items } = polled(await within(queue.poll({ waitMs: 0, loopId: LOOP }), "poll"))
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

  test("an oversize or non-JSON reply is refused and keeps the item queued", () => {
    const queue = newQueue()
    queue.enqueue("report", null).catch(() => undefined)
    expect(queue.reply({ id: FIRST_ID, payload: "x".repeat(MAX_PAYLOAD_BYTES) })).toMatchObject({
      reason: "payload-too-large",
    })
    expect(queue.reply({ id: FIRST_ID, payload: undefined })).toMatchObject({
      reason: "invalid-arguments",
    })
    expect(queue.status([]).queued).toBe(1)
  })

  test("a timed-out request is cancelled, and its late reply is refused as cancelled", async () => {
    const queue = newQueue({ timeoutMs: TINY_TIMEOUT_MS })
    const enqueued = outcomeOf(queue.enqueue("report", null))
    const { items } = polled(await within(queue.poll({ waitMs: 0, loopId: LOOP }), "poll"))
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
    const early = outcomeOf(queue.enqueue("ui.refresh", null)).then((outcome) => {
      queuedWhenEarlyExpired = queue.status([]).queued
      return outcome
    })
    const late = outcomeOf(queue.enqueue("ui.refresh", null))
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
    const pending = outcomeOf(queue.enqueue("report", null))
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
    const { items } = polled(await within(reader.poll({ waitMs: 0, loopId: LOOP }), "poll"))
    expect(items.map((item) => item.id)).toEqual([FIRST_ID])
  })

  test("a boot nonce that cannot form a queue id is refused and nothing is stored", () => {
    expect(() => createBridgeQueue(() => "bad nonce")).toThrow("bridge boot nonce")
    expect(host[QUEUE_KEY]).toBeUndefined()
  })
})
