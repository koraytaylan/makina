import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { stopRequestPath } from "../src/checkpoint.ts"
import { startStopMonitor } from "../src/runControl.ts"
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

test("a dashboard stop marker interrupts every tracked session immediately", async () => {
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
    await writeFile(stopRequestPath(root, "0001-a"), "now\n")
    await within(stopped)
    expect(interrupts.toSorted((left, right) => left.localeCompare(right))).toEqual([
      "child-a",
      "child-b",
    ])
    expect((monitor.controller.signal.reason as Error).message).toBe(
      "stop requested from the dashboard",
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
