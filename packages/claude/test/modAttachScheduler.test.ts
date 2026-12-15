/**
 * Tests for the bounded `/attach` lane scheduler: lane classification, FIFO ordering within each
 * serialized lane, parallel dispatch across independent lanes up to the concurrency cap, and
 * fail-fast draining on delivery errors.
 */
import { expect, test } from "bun:test"
import type { HostRequest } from "../src/bridgeProtocol.ts"
import { createAttachScheduler, laneForRequest } from "../src/modAttachScheduler.ts"

const BOUNDED_CAP = 2
const THREE_TASKS = 3
const NEXT_TICK_MS = 10
const SPAWN_CEILING = 20

function requestOf(id: string, payload: HostRequest["payload"]): HostRequest {
  return { id, payload }
}

test("laneForRequest serializes role spawns, per-agent turns, and conversation frames while keeping refreshes/lists concurrent", () => {
  expect(
    laneForRequest(requestOf("1", { kind: "role.register", specFile: "/state/spec.json" })),
  ).toBe("role:spawn")
  expect(
    laneForRequest(
      requestOf("2", {
        kind: "role.spawn",
        admissionId: "admit-1",
        type: "makina:r-1234abcd",
        description: "Developer [role]",
        promptFile: "/state/prompt.txt",
        ceiling: SPAWN_CEILING,
      }),
    ),
  ).toBe("role:spawn")
  expect(
    laneForRequest(
      requestOf("3", {
        kind: "role.send",
        admissionId: "admit-2",
        agentId: "a1",
        promptFile: "/state/prompt.txt",
      }),
    ),
  ).toBe("agent:a1")
  expect(laneForRequest(requestOf("4", { kind: "role.stop", agentId: "a2" }))).toBe("agent:a2")
  expect(laneForRequest(requestOf("5", { kind: "role.refusals", agentId: "a2" }))).toBe("agent:a2")
  expect(laneForRequest(requestOf("6", { kind: "role.list" }))).toBeUndefined()
  expect(laneForRequest(requestOf("7", { kind: "role.host" }))).toBeUndefined()
  expect(laneForRequest(requestOf("8", { kind: "ui.refresh" }))).toBeUndefined()
  expect(laneForRequest(requestOf("9", { kind: "summary", text: "done" }))).toBe("conversation")
})

test("createAttachScheduler runs distinct lanes concurrently up to maxConcurrency while preserving per-lane FIFO order", async () => {
  const scheduler = createAttachScheduler(BOUNDED_CAP)
  const started: string[] = []
  const finished: string[] = []
  let active = 0
  let peak = 0
  const gates = new Map<string, () => void>()

  const enqueue = (lane: string | undefined, label: string): void => {
    scheduler.enqueue(lane, () => {
      started.push(label)
      active += 1
      if (active > peak) {
        peak = active
      }
      return new Promise<void>((resolve) => {
        gates.set(label, () => {
          active -= 1
          finished.push(label)
          resolve()
        })
      })
    })
  }

  enqueue("agent:a1", "a1-first")
  enqueue("agent:a1", "a1-second")
  enqueue("agent:a2", "a2-first")
  enqueue(undefined, "refresh-first")
  await Bun.sleep(0)

  // Only a1-first and a2-first start immediately due to BOUNDED_CAP = 2, and a1-second waits on agent:a1.
  expect(started).toEqual(["a1-first", "a2-first"])
  expect(peak).toBe(BOUNDED_CAP)

  gates.get("a2-first")?.()
  await Bun.sleep(0)
  expect(started).toEqual(["a1-first", "a2-first", "refresh-first"])

  gates.get("a1-first")?.()
  await Bun.sleep(0)
  expect(started).toEqual(["a1-first", "a2-first", "refresh-first", "a1-second"])

  gates.get("refresh-first")?.()
  gates.get("a1-second")?.()
  await scheduler.drain()
  expect(finished).toHaveLength(THREE_TASKS + 1)
})

test("createAttachScheduler surfaces task rejection through failure and drain without stalling", async () => {
  const scheduler = createAttachScheduler(BOUNDED_CAP)
  const boom = new Error("delivery crashed")
  let queuedRan = false

  scheduler.enqueue("conversation", async () => {
    await Bun.sleep(NEXT_TICK_MS)
    throw boom
  })
  scheduler.enqueue("conversation", () => {
    queuedRan = true
    return Promise.resolve()
  })

  await expect(scheduler.failure).rejects.toThrow("delivery crashed")
  await expect(scheduler.drain()).rejects.toThrow("delivery crashed")
  expect(queuedRan).toBe(false)
})
