import { afterEach, expect, test } from "bun:test"
import { isQueueId } from "../src/bridgeGuards.ts"
import { MAX_PAYLOAD_BYTES } from "../src/bridgeProtocol.ts"
import { type BridgeProducer, createBridgeQueue, type EnqueueResult } from "../src/bridgeQueue.ts"
import type { HostRequestPayload } from "../src/bridgeRequests.ts"
import {
  closeQueues,
  created,
  queueClosed,
  queuedCount,
  recordingSubscriber,
} from "./claudeBridgeQueueHarness.ts"

/** Refusal text of a payload that is not a known request kind. */
const UNKNOWN_KIND_MESSAGE = "host request payload is not a known request kind"
/** Refusal text of a closed queue. */
const CLOSED_MESSAGE = "the connection to Claude Code is closed"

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

test("enqueue: a queued notice is pushed to the attached subscriber at once, under its id", () => {
  const queue = openProducer()
  const { pushed, ends, subscriber } = recordingSubscriber()
  queue.subscribe(subscriber)
  const id = acceptedId(queue.enqueue(notice("ready")))
  expect(pushed).toEqual([{ id, payload: { kind: "notice", text: "ready" } }])
  expect(ends).toEqual([])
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
  expect(queuedCount()).toBe(1)
  queue.reply({ id: firstId, payload: null })
  const after = queue.enqueue({ kind: "ui.refresh" })
  expect(acceptedId(after)).not.toBe(firstId)
  expect(after).toMatchObject({ status: "queued" })
})

test("enqueue: a ui.refresh that coalesces into one already pushed is pushed once more when that one is acked", () => {
  const queue = openProducer()
  const { pushed, subscriber } = recordingSubscriber()
  queue.subscribe(subscriber)
  const firstId = acceptedId(queue.enqueue({ kind: "ui.refresh" }))
  const burst = [queue.enqueue({ kind: "ui.refresh" }), queue.enqueue({ kind: "ui.refresh" })]
  for (const result of burst) {
    expect(result).toMatchObject({ id: firstId, status: "coalesced" })
  }
  expect(pushed.map(({ id }) => id)).toEqual([firstId])
  queue.reply({ id: firstId, payload: null })
  expect(pushed).toHaveLength(2)
  expect(pushed[1]).toMatchObject({ payload: { kind: "ui.refresh" } })
  expect(pushed[1]?.id).not.toBe(firstId)
  queue.reply({ id: pushed[1]?.id ?? "", payload: null })
  expect({ pushed: pushed.length, queued: queuedCount() }).toEqual({ pushed: 2, queued: 0 })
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
  expect(queuedCount()).toBe(ids.length)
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
  expect(queuedCount()).toBe(0)
})

test("enqueue: a payload over the byte cap is refused as payload-too-large, and the queue is unchanged", () => {
  const queue = openProducer()
  queue.enqueue(notice("kept"))
  expect(queue.enqueue(notice("x".repeat(MAX_PAYLOAD_BYTES)))).toEqual({
    ok: false,
    reason: "payload-too-large",
    message: `host request payload exceeds ${MAX_PAYLOAD_BYTES} bytes`,
  })
  expect(queuedCount()).toBe(1)
})

test("enqueue: a closed queue refuses as closed, and nothing is queued", async () => {
  const queue = openProducer()
  await queue.close()
  expect(queue.enqueue(notice("late"))).toEqual({
    ok: false,
    reason: "closed",
    message: CLOSED_MESSAGE,
  })
  expect({ queued: queuedCount(), closed: queueClosed() }).toEqual({ queued: 0, closed: true })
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
