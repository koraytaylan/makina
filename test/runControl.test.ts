import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { stopRequestPath } from "../src/checkpoint.ts"
import { parentAbortCause, startStopMonitor } from "../src/runControl.ts"
import type { SessionApi } from "../src/sessions.ts"

const dirs: string[] = []

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function fixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "makina-run-control-"))
  dirs.push(root)
  await mkdir(join(root, ".makina", "factory", "0001-a"), { recursive: true })
  return root
}

function fakeApi(interrupts: string[]): SessionApi {
  return {
    interrupt: (input: { sessionID: string }) => {
      interrupts.push(input.sessionID)
      return Promise.resolve(undefined)
    },
  } as unknown as SessionApi
}

function aborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
}

function within<T>(promise: Promise<T>, timeoutMs = 5000): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) =>
      setTimeout(() => reject(new Error("timed out waiting for stop")), timeoutMs),
    ),
  ])
}

test("a chat stop marker interrupts every tracked session immediately and names its route", async () => {
  const root = await fixture()
  const interrupts: string[] = []
  const sessions = new Set(["child-a", "child-b"])
  const monitor = startStopMonitor({
    root,
    slug: "0001-a",
    api: fakeApi(interrupts),
    sessions,
    log: () => undefined,
  })
  try {
    const stopped = aborted(monitor.controller.signal)
    await writeFile(
      stopRequestPath(root, "0001-a"),
      `${JSON.stringify({ source: "chat", requestedAt: Date.now() })}\n`,
    )
    await within(stopped)
    expect(interrupts.toSorted((left, right) => left.localeCompare(right))).toEqual([
      "child-a",
      "child-b",
    ])
    expect((monitor.controller.signal.reason as Error).message).toBe(
      "stop requested from /makina-stop-plan",
    )
  } finally {
    monitor.dispose()
  }
})

test("a legacy timestamp-only marker still stops the run without crediting the dashboard", async () => {
  const root = await fixture()
  const monitor = startStopMonitor({
    root,
    slug: "0001-a",
    api: fakeApi([]),
    sessions: new Set(),
    log: () => undefined,
  })
  try {
    const stopped = aborted(monitor.controller.signal)
    await writeFile(stopRequestPath(root, "0001-a"), "now\n")
    await within(stopped)
    expect((monitor.controller.signal.reason as Error).message).toBe(
      "stop requested from an unattributed stop marker",
    )
  } finally {
    monitor.dispose()
  }
})

test("a parent interruption interrupts sessions and preserves its cause", async () => {
  const root = await fixture()
  const interrupts: string[] = []
  const parent = new AbortController()
  const sessions = new Set(["child-a"])
  const monitor = startStopMonitor({
    root,
    slug: "0001-a",
    api: fakeApi(interrupts),
    sessions,
    parentSignal: parent.signal,
    log: () => undefined,
  })
  try {
    const stopped = aborted(monitor.controller.signal)
    parent.abort(new Error("plugin unloaded"))
    await within(stopped)
    expect(interrupts).toEqual(["child-a"])
    expect((monitor.controller.signal.reason as Error).message).toBe("plugin unloaded")
  } finally {
    monitor.dispose()
  }
})

test("disposing a settled run stops observing new stop markers", async () => {
  const root = await fixture()
  const interrupts: string[] = []
  const monitor = startStopMonitor({
    root,
    slug: "0001-a",
    api: fakeApi(interrupts),
    sessions: new Set(),
    log: () => undefined,
  })
  monitor.dispose()
  await writeFile(stopRequestPath(root, "0001-a"), "now\n")
  const observationWindowMs = 700
  await new Promise((resolve) => setTimeout(resolve, observationWindowMs))
  expect(monitor.controller.signal.aborted).toBe(false)
  expect(interrupts).toEqual([])
})

/** Short interrupt bound so a hung host request settles inside the test window. */
const HUNG_INTERRUPT_TIMEOUT_MS = 50
/** Observation window long enough for every bounded interrupt to time out. */
const HUNG_INTERRUPT_SETTLE_MS = 200

test("a hung host interrupt never defers aborting the run signal", async () => {
  const root = await fixture()
  const interrupts: string[] = []
  const cancelled: string[] = []
  const logs: string[] = []
  const api = {
    interrupt: (input: { sessionID: string }, options?: { signal?: AbortSignal }) => {
      interrupts.push(input.sessionID)
      options?.signal?.addEventListener("abort", () => cancelled.push(input.sessionID), {
        once: true,
      })
      return new Promise(() => undefined)
    },
  } as unknown as SessionApi
  const sessions = new Set(["child-a", "child-b"])
  const parent = new AbortController()
  const monitor = startStopMonitor({
    root,
    slug: "0001-a",
    api,
    sessions,
    parentSignal: parent.signal,
    log: (message) => logs.push(message),
    interruptTimeoutMs: HUNG_INTERRUPT_TIMEOUT_MS,
  })
  try {
    // Role cleanup untracks sessions once the signal aborts; the snapshot must already be taken.
    monitor.controller.signal.addEventListener("abort", () => sessions.clear(), { once: true })
    parent.abort(new Error("plugin unloaded"))
    expect(monitor.controller.signal.aborted).toBe(true)
    expect((monitor.controller.signal.reason as Error).message).toBe("plugin unloaded")
    expect(interrupts.toSorted((left, right) => left.localeCompare(right))).toEqual([
      "child-a",
      "child-b",
    ])
    await new Promise((resolve) => setTimeout(resolve, HUNG_INTERRUPT_SETTLE_MS))
    expect(cancelled.toSorted((left, right) => left.localeCompare(right))).toEqual([
      "child-a",
      "child-b",
    ])
    expect(logs.filter((line) => line.includes("timed out"))).toHaveLength(2)
  } finally {
    monitor.dispose()
  }
})

test("a parent string reason is preserved as the stop cause", async () => {
  const root = await fixture()
  const parent = new AbortController()
  const monitor = startStopMonitor({
    root,
    slug: "0001-a",
    api: fakeApi([]),
    sessions: new Set(),
    parentSignal: parent.signal,
    log: () => undefined,
  })
  try {
    parent.abort("host shutting down")
    await within(aborted(monitor.controller.signal))
    expect((monitor.controller.signal.reason as Error).message).toBe("host shutting down")
  } finally {
    monitor.dispose()
  }
})

test("an abort reason without a message still names a non-empty cause", () => {
  const plain = new AbortController()
  plain.abort()
  expect(parentAbortCause(plain.signal.reason)).toBe((plain.signal.reason as Error).message)
  expect(parentAbortCause(new DOMException("", "TimeoutError"))).toBe("TimeoutError")
  const blank = Object.assign(new Error("placeholder"), { message: "" })
  expect(parentAbortCause(blank)).toBe("parent signal aborted")
  expect(parentAbortCause("  ")).toBe("parent signal aborted")
  expect(parentAbortCause(undefined)).toBe("parent signal aborted")
  expect(parentAbortCause({ code: 1 })).toBe("parent signal aborted")
})
