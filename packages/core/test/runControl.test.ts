import { afterEach, expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { stopRequestPath } from "../src/checkpoint.ts"
import { STOP_PLAN_COMMAND_TEXT } from "../src/commandText.ts"
import { compareCodeUnits } from "../src/compare.ts"
import { SESSION_ID_FIELD } from "../src/externalKeys.ts"
import {
  interruptSession,
  parentAbortCause,
  type StopMonitor,
  startStopMonitor,
} from "../src/runControl.ts"
import type { SessionApi } from "../src/sessions.ts"
import { scratchDirectories } from "./execution.ts"
import { pollUntil, within } from "./timing.ts"

const SLUG = "0001-a"
const scratch = scratchDirectories("makina-run-control-")
/** Monitors started by the current test; disposal is idempotent, so a test may dispose early. */
const monitors: StopMonitor[] = []

afterEach(() => {
  for (const started of monitors.splice(0)) {
    started.dispose()
  }
})

async function fixture(): Promise<string> {
  const root = await scratch()
  await mkdir(join(root, ".makina", "factory", SLUG), { recursive: true })
  return root
}

/** Start a tracked monitor on {@link SLUG} with idle defaults that `overrides` replace. */
function monitor(
  root: string,
  overrides: Partial<Parameters<typeof startStopMonitor>[0]> = {},
): StopMonitor {
  const started = startStopMonitor({
    root,
    slug: SLUG,
    api: fakeApi([]),
    sessions: new Set(),
    log: () => undefined,
    ...overrides,
  })
  monitors.push(started)
  return started
}

function fakeApi(interrupts: string[]): SessionApi {
  return {
    interrupt: (input: { [SESSION_ID_FIELD]: string }) => {
      interrupts.push(input.sessionID)
      return Promise.resolve(undefined)
    },
  } as unknown as SessionApi
}

function aborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve()
  }
  return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
}

test("a chat stop marker interrupts every tracked session immediately and names its route", async () => {
  const root = await fixture()
  const interrupts: string[] = []
  const { controller } = monitor(root, {
    api: fakeApi(interrupts),
    sessions: new Set(["child-a", "child-b"]),
  })
  const stopped = aborted(controller.signal)
  await writeFile(
    stopRequestPath(root, SLUG),
    `${JSON.stringify({ source: "chat", requestedAt: Date.now() })}\n`,
  )
  await within(stopped, "stop")
  expect(interrupts.toSorted(compareCodeUnits)).toEqual(["child-a", "child-b"])
  expect((controller.signal.reason as Error).message).toBe(
    `stop requested from /${STOP_PLAN_COMMAND_TEXT.name}`,
  )
})

test("a legacy timestamp-only marker still stops the run without crediting the dashboard", async () => {
  const root = await fixture()
  const { controller } = monitor(root)
  const stopped = aborted(controller.signal)
  await writeFile(stopRequestPath(root, SLUG), "now\n")
  await within(stopped, "stop")
  expect((controller.signal.reason as Error).message).toBe(
    "stop requested from an unidentified source",
  )
})

test("a parent interruption interrupts sessions and preserves its cause", async () => {
  const root = await fixture()
  const interrupts: string[] = []
  const parent = new AbortController()
  const { controller } = monitor(root, {
    api: fakeApi(interrupts),
    sessions: new Set(["child-a"]),
    parentSignal: parent.signal,
  })
  const stopped = aborted(controller.signal)
  parent.abort(new Error("plugin unloaded"))
  await within(stopped, "stop")
  expect(interrupts).toEqual(["child-a"])
  expect((controller.signal.reason as Error).message).toBe("plugin unloaded")
})

test("disposing a settled run stops observing new stop markers", async () => {
  const root = await fixture()
  const interrupts: string[] = []
  const { controller, dispose } = monitor(root, { api: fakeApi(interrupts) })
  // A monitor armed just after it with the same interval: each of its looks follows one the disposed monitor would take.
  const control = monitor(root)
  dispose()
  await writeFile(stopRequestPath(root, SLUG), "now\n")
  await within(aborted(control.controller.signal), "the control monitor's stop")
  // A monitor armed now stops one interval later, once the disposed monitor's look at that time would have settled.
  await within(aborted(monitor(root).controller.signal), "a later monitor's stop")
  expect(controller.signal.aborted).toBe(false)
  expect(interrupts).toEqual([])
})

/** Short interrupt bound so a hung host request settles inside the test window. */
const HUNG_INTERRUPT_TIMEOUT_MS = 50
/** How long a test looks for every bounded interrupt to time out, however late a loaded machine runs its timers. */
const SETTLE_POLL = { attempts: 500, intervalMs: 10 }

test("a refused host interrupt is logged and never throws, so a stop continues past it", async () => {
  const logged: string[] = []
  const api = {
    interrupt: () => Promise.reject(new Error("host refused the interrupt")),
  } as unknown as SessionApi
  await expect(
    interruptSession(api, "session-1", HUNG_INTERRUPT_TIMEOUT_MS, (message) =>
      logged.push(message),
    ),
  ).resolves.toBeUndefined()
  expect(logged).toEqual(["stop interrupt for session-1 failed: host refused the interrupt"])
})

test("a session without an interrupt capability is skipped without a log line", async () => {
  const logged: string[] = []
  await expect(
    interruptSession({} as SessionApi, "session-2", HUNG_INTERRUPT_TIMEOUT_MS, (m) =>
      logged.push(m),
    ),
  ).resolves.toBeUndefined()
  expect(logged).toEqual([])
})

test("a hung host interrupt never defers aborting the run signal", async () => {
  const root = await fixture()
  const interrupts: string[] = []
  const cancelled: string[] = []
  const logs: string[] = []
  const api = {
    interrupt: (input: { [SESSION_ID_FIELD]: string }, options?: { signal?: AbortSignal }) => {
      interrupts.push(input.sessionID)
      options?.signal?.addEventListener("abort", () => cancelled.push(input.sessionID), {
        once: true,
      })
      return new Promise(() => undefined)
    },
  } as unknown as SessionApi
  const sessions = new Set(["child-a", "child-b"])
  const parent = new AbortController()
  const { controller } = monitor(root, {
    api,
    sessions,
    parentSignal: parent.signal,
    log: (message) => logs.push(message),
    interruptTimeoutMs: HUNG_INTERRUPT_TIMEOUT_MS,
  })
  // Role cleanup untracks sessions once the signal aborts; the snapshot must already be taken.
  controller.signal.addEventListener("abort", () => sessions.clear(), { once: true })
  parent.abort(new Error("plugin unloaded"))
  expect(controller.signal.aborted).toBe(true)
  expect((controller.signal.reason as Error).message).toBe("plugin unloaded")
  expect(interrupts.toSorted(compareCodeUnits)).toEqual(["child-a", "child-b"])
  const timedOut = () => logs.filter((line) => line.includes("timed out")).length
  expect(await pollUntil(() => cancelled.length >= 2 && timedOut() >= 2, SETTLE_POLL)).toBe(true)
  expect(cancelled.toSorted(compareCodeUnits)).toEqual(["child-a", "child-b"])
  expect(logs.filter((line) => line.includes("timed out"))).toHaveLength(2)
})

test("a parent string reason is preserved as the stop cause", async () => {
  const root = await fixture()
  const parent = new AbortController()
  const { controller } = monitor(root, { parentSignal: parent.signal })
  parent.abort("host shutting down")
  await within(aborted(controller.signal), "stop")
  expect((controller.signal.reason as Error).message).toBe("host shutting down")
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
