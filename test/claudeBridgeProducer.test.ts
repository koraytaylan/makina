import { afterEach, expect, test } from "bun:test"
import { BRIDGE_POLL_WAIT_MS, isQueueId, MAX_PAYLOAD_BYTES } from "../src/claude/bridgeProtocol.ts"
import {
  type BridgeProducer,
  createBridgeQueue,
  type EnqueueResult,
  MAX_ACK_WAIT_MS,
} from "../src/claude/bridgeQueue.ts"
import type { HostRequestPayload } from "../src/claude/bridgeRequests.ts"
import {
  AWAIT_MS,
  closeQueues,
  created,
  FRACTIONAL_WAIT_MS,
  UNCANCELLED,
} from "./claudeBridgeHarness.ts"
import { within } from "./timing.ts"

/** Loop identity the held polls use. */
const LOOP = "producer-loop"
/** Wait bounds the RangeError test names: below zero, not an integer, and one past the cap. */
const NEGATIVE_WAIT_MS = -1
const OVER_CAP_WAIT_MS = MAX_ACK_WAIT_MS + 1
/** A request id the producer never issued. */
const NEVER_ISSUED_ID = "req-999"
/** Refusal text of a payload that is not a known request kind. */
const UNKNOWN_KIND_MESSAGE = "host request payload is not a known request kind"
/** Refusal text of a closed queue. */
const CLOSED_MESSAGE = "the bridge is closed"

afterEach(closeQueues)

/** A notice payload with the given text. */
function notice(text: string): HostRequestPayload {
  return { kind: "notice", text }
}

/** Opens a producer over the shared queue state and tracks it for closing. */
function openProducer(): BridgeProducer {
  const queue = createBridgeQueue()
  created.push(queue)
  return queue
}

/** The id of an accepted enqueue; a refusal fails the test with its message. */
function acceptedId(result: EnqueueResult): string {
  if (!("id" in result)) {
    throw new Error(`enqueue refused: ${result.message}`)
  }
  return result.id
}

/** The queued count the status tool reports, read without a poll. */
function queuedCount(queue: BridgeProducer): number {
  const status = queue.status([])
  if (!status.ok) {
    throw new Error(`status refused: ${status.message}`)
  }
  return status.queued
}

test("enqueue: a queued notice is delivered by the held poll at once, under its id", async () => {
  const queue = openProducer()
  const held = queue.poll({ waitMs: BRIDGE_POLL_WAIT_MS, loopId: LOOP }, UNCANCELLED)
  const id = acceptedId(queue.enqueue(notice("ready")))
  const answer = await within(held, "held poll", AWAIT_MS)
  expect(answer).toEqual({
    ok: true,
    items: [{ id, payload: { kind: "notice", text: "ready" } }],
    closed: false,
  })
})

test("enqueue: a ui.refresh still unacked coalesces into its id, and a refresh after its ack queues again", () => {
  const queue = openProducer()
  const first = queue.enqueue({ kind: "ui.refresh" })
  const firstId = acceptedId(first)
  expect(first).toMatchObject({ ok: true, status: "queued" })
  expect(queue.enqueue({ kind: "ui.refresh" })).toEqual({
    ok: true,
    id: firstId,
    status: "coalesced",
  })
  expect(queuedCount(queue)).toBe(1)
  queue.reply({ id: firstId, payload: null })
  const after = queue.enqueue({ kind: "ui.refresh" })
  expect(acceptedId(after)).not.toBe(firstId)
  expect(after).toMatchObject({ status: "queued" })
})

test("enqueue: other kinds never coalesce, and each queued request gets its own valid id", () => {
  const queue = openProducer()
  const ids = [
    acceptedId(queue.enqueue(notice("one"))),
    acceptedId(queue.enqueue(notice("one"))),
    acceptedId(queue.enqueue({ kind: "activity", text: "step" })),
  ]
  expect(new Set(ids).size).toBe(ids.length)
  expect(ids.every((id) => isQueueId(id))).toBe(true)
  expect(queuedCount(queue)).toBe(ids.length)
})

test("enqueue: a payload that is not a known kind is refused as invalid-arguments, and nothing is queued", () => {
  const queue = openProducer()
  const malformed = [
    { kind: "report" },
    { kind: "notice", text: "extra", extra: true },
    { kind: "ui.refresh", text: "extra" },
    { kind: "mystery", text: "unknown" },
    { kind: "notice", text: 5 },
    "a plain string",
  ] as unknown as HostRequestPayload[]
  for (const payload of malformed) {
    expect(queue.enqueue(payload)).toEqual({
      ok: false,
      reason: "invalid-arguments",
      message: UNKNOWN_KIND_MESSAGE,
    })
  }
  expect(queuedCount(queue)).toBe(0)
})

test("enqueue: a payload over the byte cap is refused as payload-too-large, and the queue is unchanged", () => {
  const queue = openProducer()
  queue.enqueue(notice("kept"))
  expect(queue.enqueue(notice("x".repeat(MAX_PAYLOAD_BYTES)))).toEqual({
    ok: false,
    reason: "payload-too-large",
    message: `host request payload exceeds ${MAX_PAYLOAD_BYTES} bytes`,
  })
  expect(queuedCount(queue)).toBe(1)
})

test("enqueue: a closed queue refuses as closed, and nothing is queued", async () => {
  const queue = openProducer()
  await queue.close()
  expect(queue.enqueue(notice("late"))).toEqual({
    ok: false,
    reason: "closed",
    message: CLOSED_MESSAGE,
  })
  expect(queue.status([])).toMatchObject({ ok: true, queued: 0, closed: true })
})

test("awaitAck: resolves acked when the mod's reply acks the request", async () => {
  const queue = openProducer()
  const id = acceptedId(queue.enqueue(notice("ack me")))
  const outcome = queue.awaitAck(id, { timeoutMs: AWAIT_MS, cancel: UNCANCELLED })
  queue.reply({ id, payload: null })
  expect(await within(outcome, "ack", AWAIT_MS)).toBe("acked")
})

test("awaitAck: every waiter of one id is woken by its ack", async () => {
  const queue = openProducer()
  const id = acceptedId(queue.enqueue(notice("shared")))
  const waiters = [
    queue.awaitAck(id, { timeoutMs: AWAIT_MS, cancel: UNCANCELLED }),
    queue.awaitAck(id, { timeoutMs: AWAIT_MS, cancel: UNCANCELLED }),
  ]
  queue.reply({ id, payload: null })
  expect(await within(Promise.all(waiters), "two waiters", AWAIT_MS)).toEqual(["acked", "acked"])
})

test("awaitAck: a wait that expires resolves timed-out and leaves the request queued", async () => {
  const queue = openProducer()
  const id = acceptedId(queue.enqueue(notice("slow")))
  const outcome = await within(
    queue.awaitAck(id, { timeoutMs: 0, cancel: UNCANCELLED }),
    "expired wait",
    AWAIT_MS,
  )
  expect(outcome).toBe("timed-out")
  expect(queuedCount(queue)).toBe(1)
})

test("awaitAck: an aborted wait resolves aborted and leaves the request queued", async () => {
  const queue = openProducer()
  const id = acceptedId(queue.enqueue(notice("cancelled")))
  const controller = new AbortController()
  const outcome = queue.awaitAck(id, { timeoutMs: AWAIT_MS, cancel: controller.signal })
  controller.abort()
  expect(await within(outcome, "aborted wait", AWAIT_MS)).toBe("aborted")
  expect(queuedCount(queue)).toBe(1)
})

test("awaitAck: a request already acked resolves acked at once, and an id never issued is unknown-id", async () => {
  const queue = openProducer()
  const id = acceptedId(queue.enqueue(notice("done")))
  queue.reply({ id, payload: null })
  expect(await queue.awaitAck(id, { timeoutMs: AWAIT_MS, cancel: UNCANCELLED })).toBe("acked")
  expect(await queue.awaitAck(NEVER_ISSUED_ID, { timeoutMs: AWAIT_MS, cancel: UNCANCELLED })).toBe(
    "unknown-id",
  )
})

test("awaitAck: closing the queue settles a waiting ack as closed", async () => {
  const queue = openProducer()
  const id = acceptedId(queue.enqueue(notice("pending")))
  const outcome = queue.awaitAck(id, { timeoutMs: AWAIT_MS, cancel: UNCANCELLED })
  await queue.close()
  expect(await within(outcome, "closed wait", AWAIT_MS)).toBe("closed")
})

test("awaitAck: a wait outside the named bound throws a RangeError and queues nothing", () => {
  const queue = openProducer()
  const id = acceptedId(queue.enqueue(notice("bounded")))
  for (const timeoutMs of [NEGATIVE_WAIT_MS, FRACTIONAL_WAIT_MS, OVER_CAP_WAIT_MS]) {
    expect(() => queue.awaitAck(id, { timeoutMs, cancel: UNCANCELLED })).toThrow(
      `ack wait must be an integer from 0 to ${MAX_ACK_WAIT_MS} ms`,
    )
  }
  expect(queuedCount(queue)).toBe(1)
})

test("replies: a repeat reply is already-acked, and a reply after close is refused as closed", async () => {
  const queue = openProducer()
  const id = acceptedId(queue.enqueue(notice("once")))
  expect(queue.reply({ id, payload: null })).toEqual({ ok: true, id, status: "acked" })
  expect(queue.reply({ id, payload: null })).toEqual({ ok: true, id, status: "already-acked" })
  await queue.close()
  expect(queue.reply({ id, payload: null })).toEqual({
    ok: false,
    reason: "closed",
    message: CLOSED_MESSAGE,
  })
})
