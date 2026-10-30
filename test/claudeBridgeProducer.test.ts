import { afterEach, expect, test } from "bun:test"
import { BRIDGE_POLL_WAIT_MS, isQueueId, MAX_PAYLOAD_BYTES } from "../src/claude/bridgeProtocol.ts"
import {
  type BridgeProducer,
  createBridgeQueue,
  type EnqueueResult,
} from "../src/claude/bridgeQueue.ts"
import type { HostRequestPayload } from "../src/claude/bridgeRequests.ts"
import { AWAIT_MS, closeQueues, created, UNCANCELLED } from "./claudeBridgeHarness.ts"
import { within } from "./timing.ts"

/** Loop identity the held polls use. */
const LOOP = "producer-loop"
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
