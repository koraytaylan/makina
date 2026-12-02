import { expect, test } from "bun:test"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import type { SessionApi } from "@makina/core/sessions.ts"
import { type InitHost, moveInitializedSession } from "../src/initSession.ts"
import { moveEvents } from "./moveEvents.ts"

const TEST_TIMEOUT_MS = 20
const TARGET = "/target"

/** The fake host with its move capability bound, as the plugin binds the real one. */
function initHost(api: SessionApi): InitHost {
  if (!api.move) {
    throw new Error("fake host lacks move")
  }
  return { api, move: api.move.bind(api) }
}

test("a matching durable move confirms admission despite stale metadata and unrelated events", async () => {
  const events = moveEvents()
  const api = {
    move: () => Promise.resolve(),
    get: () => {
      queueMicrotask(() => {
        events.emit({
          type: "session.moved",
          data: { [SESSION_ID_FIELD]: "other", location: { directory: TARGET } },
        })
        events.emit({
          type: "session.moved",
          data: { [SESSION_ID_FIELD]: "test", location: { directory: "/wrong" } },
        })
        events.emit({
          type: "session.moved",
          data: { [SESSION_ID_FIELD]: "test", location: { directory: TARGET } },
        })
      })
      return Promise.resolve({ directory: "/old" })
    },
  } as unknown as SessionApi
  await moveInitializedSession(initHost(api), events.event, {
    sessionId: "test",
    directory: TARGET,
  })
  expect(events.active()).toBe(0)
})

test("an already visible move succeeds without requiring another move event", async () => {
  const events = moveEvents()
  const api = {
    move: () => Promise.resolve(),
    get: () => Promise.resolve({ directory: TARGET }),
  } as unknown as SessionApi
  await moveInitializedSession(initHost(api), events.event, {
    sessionId: "test",
    directory: TARGET,
  })
  expect(events.active()).toBe(0)
})

test("unrelated move events cannot confirm a move and its timeout disposes the subscription", async () => {
  const events = moveEvents()
  const api = {
    move: () => Promise.resolve(),
    get: () => {
      events.emit({
        type: "session.moved",
        data: { [SESSION_ID_FIELD]: "other", location: { directory: TARGET } },
      })
      events.emit({
        type: "session.moved",
        data: { [SESSION_ID_FIELD]: "test", location: { directory: "/wrong" } },
      })
      return Promise.resolve({ directory: "/old" })
    },
  } as unknown as SessionApi
  await expect(
    moveInitializedSession(
      initHost(api),
      events.event,
      { sessionId: "test", directory: TARGET },
      TEST_TIMEOUT_MS,
    ),
  ).rejects.toThrow("timed out awaiting host confirmation")
  expect(events.active()).toBe(0)
})

test("the confirmation deadline also aborts a stalled host request", async () => {
  const events = moveEvents()
  let aborted = false
  const api = {
    move: (_input: unknown, { signal }: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            aborted = true
            reject(new Error("request cancelled"))
          },
          { once: true },
        )
      }),
  } as unknown as SessionApi
  await expect(
    moveInitializedSession(
      initHost(api),
      events.event,
      { sessionId: "test", directory: TARGET },
      TEST_TIMEOUT_MS,
    ),
  ).rejects.toThrow("timed out awaiting host confirmation")
  expect(aborted).toBe(true)
  expect(events.active()).toBe(0)
})

test("host request failures preserve the repository diagnostic and dispose the stream", async () => {
  const events = moveEvents()
  const api = {
    move: () => Promise.reject(new Error("host rejected move")),
  } as unknown as SessionApi
  await expect(
    moveInitializedSession(initHost(api), events.event, { sessionId: "test", directory: TARGET }),
  ).rejects.toThrow(
    "repository initialized in /target, but session move failed: host rejected move",
  )
  expect(events.active()).toBe(0)
})

test("a matching event is retained when emitted before move admission returns", async () => {
  const events = moveEvents()
  const api = {
    move: () => {
      events.emit({
        type: "session.moved",
        data: { [SESSION_ID_FIELD]: "test", location: { directory: TARGET } },
      })
      return Promise.resolve()
    },
    get: () => Promise.resolve({ directory: "/old" }),
  } as unknown as SessionApi
  await moveInitializedSession(initHost(api), events.event, {
    sessionId: "test",
    directory: TARGET,
  })
  expect(events.active()).toBe(0)
})
