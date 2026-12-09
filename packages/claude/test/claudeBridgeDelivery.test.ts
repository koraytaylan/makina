import { afterEach, describe, expect, test } from "bun:test"
import { noop } from "@makina/core/noop.ts"
import { within } from "@makina/core/test/timing.ts"
import { MAX_SETTLED_IDS, MAX_UNACKED_REQUESTS } from "../src/bridgeProtocol.ts"
import {
  acked,
  closeQueues,
  FIRST_ID,
  NONCE,
  newQueue,
  okOrThrow,
  queueClosed,
  queuedCount,
  recordingSubscriber,
  SECOND_ID,
  seedItem,
  UNCANCELLED,
  UNISSUED_ID,
} from "./claudeBridgeQueueHarness.ts"

afterEach(closeQueues)

/** A notice request carrying `text`. */
function notice(text: string) {
  return { kind: "notice" as const, text }
}

describe("subscription", () => {
  test("a subscriber is pushed nothing while nothing is queued, then each request the moment it is queued", () => {
    const queue = newQueue()
    const { pushed, ends, subscriber } = recordingSubscriber()
    queue.subscribe(subscriber)
    expect(pushed).toEqual([])
    const first = okOrThrow(queue.enqueue(notice("one")), "enqueue")
    expect(pushed.map((request) => request.payload)).toEqual([notice("one")])
    const second = okOrThrow(queue.enqueue(notice("two")), "enqueue")
    expect(pushed).toEqual([
      { id: first.id, payload: notice("one") },
      { id: second.id, payload: notice("two") },
    ])
    expect(ends).toEqual([])
  })

  test("a newer subscriber supersedes the older one, which is told once and pushed nothing more", () => {
    const queue = newQueue()
    const older = recordingSubscriber()
    queue.subscribe(older.subscriber)
    const newer = recordingSubscriber()
    queue.subscribe(newer.subscriber)
    queue.enqueue(notice("after the takeover"))
    expect(older.ends).toEqual(["superseded"])
    expect(older.pushed).toEqual([])
    expect(newer.ends).toEqual([])
    expect(newer.pushed.map((request) => request.payload)).toEqual([notice("after the takeover")])
  })

  test("a close ends the subscription as closed, and a subscriber of the closed queue is ended at once", async () => {
    const queue = newQueue()
    const attached = recordingSubscriber()
    queue.subscribe(attached.subscriber)
    await queue.close()
    expect(attached.ends).toEqual(["closed"])
    const late = recordingSubscriber()
    const detach = queue.subscribe(late.subscriber)
    expect(late.ends).toEqual(["closed"])
    expect(late.pushed).toEqual([])
    detach()
    expect(queueClosed()).toBe(true)
  })
})

describe("at-least-once delivery", () => {
  test("an unanswered request is pushed again to each next subscriber until its reply arrives", () => {
    const queue = newQueue()
    seedItem(FIRST_ID, { phase: "done" })
    const first = recordingSubscriber()
    queue.subscribe(first.subscriber)
    const afterLoss = recordingSubscriber()
    queue.subscribe(afterLoss.subscriber)
    expect(afterLoss.pushed).toEqual(first.pushed)
    expect(afterLoss.pushed).toEqual([{ id: FIRST_ID, payload: { phase: "done" } }])
    expect(queue.reply({ id: FIRST_ID, payload: { acked: true } })).toEqual(acked(FIRST_ID))
    const afterReply = recordingSubscriber()
    queue.subscribe(afterReply.subscriber)
    expect(afterReply.pushed).toEqual([])
  })

  test("every unanswered request is pushed to a new subscriber, in queue order", () => {
    const queue = newQueue()
    seedItem(FIRST_ID, "a")
    seedItem(SECOND_ID, "b")
    const { pushed, subscriber } = recordingSubscriber()
    queue.subscribe(subscriber)
    expect(pushed.map((item) => item.id)).toEqual([FIRST_ID, SECOND_ID])
    expect(pushed.map((item) => item.payload)).toEqual(["a", "b"])
  })
})

describe("the bound on unanswered requests", () => {
  test("past MAX_UNACKED_REQUESTS the oldest request no producer waits on is dropped, and the newest is kept", () => {
    const queue = newQueue()
    const ids: string[] = []
    for (let index = 0; index <= MAX_UNACKED_REQUESTS; index += 1) {
      ids.push(okOrThrow(queue.enqueue(notice(`notice ${index}`)), "enqueue").id)
    }
    expect(queuedCount()).toBe(MAX_UNACKED_REQUESTS)
    const { pushed, subscriber } = recordingSubscriber()
    queue.subscribe(subscriber)
    expect(pushed.map((request) => request.id)).toEqual(ids.slice(1))
    expect(queue.reply({ id: ids[0] ?? "", payload: null })).toMatchObject({ reason: "unknown-id" })
  })

  test("a request a producer waits on is never dropped for the bound: the oldest unwaited one goes instead", async () => {
    const queue = newQueue()
    const { pushed, subscriber } = recordingSubscriber()
    queue.subscribe(subscriber)
    const answer = queue.request(notice("waited on"), UNCANCELLED)
    for (let index = 0; index < MAX_UNACKED_REQUESTS; index += 1) {
      queue.enqueue(notice(`notice ${index}`))
    }
    expect(queuedCount()).toBe(MAX_UNACKED_REQUESTS)
    const [waited, dropped] = pushed
    expect(queue.reply({ id: dropped?.id ?? "", payload: null })).toMatchObject({
      reason: "unknown-id",
    })
    expect(queue.reply({ id: waited?.id ?? "", payload: { seen: true } })).toEqual(
      acked(waited?.id ?? ""),
    )
    expect(await within(answer, "the waited answer")).toEqual({ seen: true })
  })

  test("a request queued past the bound while every other is waited on is kept, and its reply answers it", async () => {
    const queue = newQueue()
    const { pushed, subscriber } = recordingSubscriber()
    queue.subscribe(subscriber)
    for (let index = 0; index < MAX_UNACKED_REQUESTS; index += 1) {
      queue.request(notice(`waited ${index}`), UNCANCELLED).catch(noop)
    }
    const answer = queue.request(notice("one more"), UNCANCELLED)
    expect(queuedCount()).toBe(MAX_UNACKED_REQUESTS + 1)
    const last = pushed.at(-1)?.id ?? ""
    expect(queue.reply({ id: last, payload: { seen: true } })).toEqual(acked(last))
    expect(await within(answer, "the last waited answer")).toEqual({ seen: true })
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
  test("an unissued id is unknown-id and leaves the queue unchanged", () => {
    const queue = newQueue()
    seedItem(FIRST_ID, null)
    expect(queue.reply({ id: UNISSUED_ID, payload: null })).toMatchObject({ reason: "unknown-id" })
    expect(queuedCount()).toBe(1)
  })
})

describe("close", () => {
  test("close discards unanswered requests, and afterwards replies, requests and the queue state show the closed state", async () => {
    const queue = newQueue()
    seedItem(FIRST_ID, null)
    await queue.close()
    expect(queue.reply({ id: FIRST_ID, payload: null })).toMatchObject({ reason: "closed" })
    expect(queue.reply({ id: UNISSUED_ID, payload: null })).toMatchObject({ reason: "closed" })
    expect(queue.enqueue(notice("too late"))).toMatchObject({ ok: false, reason: "closed" })
    expect({ queued: queuedCount(), closed: queueClosed() }).toEqual({ queued: 0, closed: true })
    await queue.close()
  })
})
