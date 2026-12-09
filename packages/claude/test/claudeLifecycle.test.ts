import { expect, test } from "bun:test"
import { noop } from "@makina/core/noop.ts"
import { startMakina } from "@makina/core/plugin.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { within } from "@makina/core/test/timing.ts"
import { saveWatchActivity } from "@makina/core/watchActivityRecord.ts"
import type { BridgeProducer } from "../src/bridgeQueue.ts"
import { createClaudeHost } from "../src/host.ts"
import {
  type ClaudeServerDeps,
  redrawingStageListener,
  startClaudeServer,
} from "../src/lifecycle.ts"
import { repository } from "./claudeBridgeHarness.ts"
import { newQueue, queuedCount, settleTo } from "./claudeBridgeQueueHarness.ts"
import {
  coreHost,
  engineConfig,
  failingDisposeHost,
  fakeQueue,
  projectDirectory,
  serveToUnload,
  serveUntilAborted,
  WAIT_LABEL,
} from "./claudeLifecycleFixtures.ts"
import { framedInput, SESSION_ID, signal } from "./claudeMcpHarness.ts"

const scratch = scratchDirectories("claude-lifecycle-redraw-")

/** Words a host name appears under; the direct host's plan description must carry none of them. */
const HOST_WORDING = /opencode|code mode/iu

/** What an unload records, in order, over the fixtures' host and queue. */
const UNLOAD_EVENTS = ["sessions.dispose:start", "sessions.dispose:end", "queue.close"]

/** Starts the Claude lifecycle on the fake queue with the test's host and serve, bounded by `label`. */
function startLifecycle(
  queue: BridgeProducer,
  deps: ClaudeServerDeps,
  label = WAIT_LABEL,
): ReturnType<typeof startClaudeServer> {
  return within(startClaudeServer(engineConfig(projectDirectory()), queue, deps), label)
}

/** The rejection an awaited promise settles with, or a marker error when it resolves. */
function labelledRejectionOf(work: Promise<unknown>, label: string): Promise<unknown> {
  return within(
    settleTo(
      work,
      () => new Error(`${label} resolved`),
      (caught: unknown) => caught,
    ),
    label,
  )
}

test("unload disposes sessions before the bridge queue closes, after the abort", async () => {
  const events: string[] = []
  const { queue } = fakeQueue(events)
  const lifecycle = await startLifecycle(
    queue,
    {
      createHost: coreHost(events),
      serve: serveUntilAborted(),
    },
    WAIT_LABEL,
  )
  const controller = new AbortController()
  const running = serveToUnload(lifecycle, framedInput([]), noop, controller.signal)
  controller.abort()
  await within(running, "unload after abort")
  expect(events).toEqual(UNLOAD_EVENTS)
})

test("a loaded engine asks the mod to redraw when work outside a run changes, and an unload ends that", () =>
  withStateHome("claude-lifecycle-redraw-", async () => {
    const events: string[] = []
    const { queue, calls } = fakeQueue(events)
    const lifecycle = await startLifecycle(queue, {
      createHost: coreHost(events),
      serve: serveUntilAborted(),
    })
    const root = await repository(scratch)
    await saveWatchActivity(root, { startedAt: 1, now: "looking" })
    expect(calls.filter((call) => call === "enqueue:ui.refresh")).toHaveLength(1)
    await within(lifecycle.unload(), WAIT_LABEL)
    await saveWatchActivity(root, { startedAt: 1, now: "looking again" })
    expect(calls.filter((call) => call === "enqueue:ui.refresh")).toHaveLength(1)
  }))

test("a connection that starts with an aborted signal ends at once and leaves the engine loaded", async () => {
  const events: string[] = []
  const { queue } = fakeQueue(events)
  const lifecycle = await startLifecycle(
    queue,
    {
      createHost: coreHost(events),
      serve: serveUntilAborted(),
    },
    WAIT_LABEL,
  )
  const aborted = new AbortController()
  aborted.abort()
  await within(lifecycle.serve(framedInput([]), noop, aborted.signal), "aborted connection")
  expect(events).toEqual([])
  await within(lifecycle.unload(), WAIT_LABEL)
  expect(events).toEqual(UNLOAD_EVENTS)
})

test("a failed reply write aborts its connection and rethrows the write failure, the engine stays loaded, and unloads once", async () => {
  const events: string[] = []
  const { queue } = fakeQueue(events)
  const lifecycle = await startLifecycle(
    queue,
    {
      createHost: coreHost(events),
      serve: (_input, output, stop) =>
        new Promise<void>((resolve) => {
          stop.addEventListener("abort", () => resolve(), { once: true })
          output("reply")
        }),
    },
    WAIT_LABEL,
  )
  const error = await labelledRejectionOf(
    lifecycle.serve(
      framedInput([]),
      () => {
        throw new Error("EPIPE")
      },
      signal(),
    ),
    "connection with a failed write",
  )
  expect((error as Error).message).toBe("the Claude Code server could not send an answer: EPIPE")
  expect(events).toEqual([])
  await within(Promise.all([lifecycle.unload(), lifecycle.unload()]), WAIT_LABEL)
  expect(events).toEqual(UNLOAD_EVENTS)
})

test("an asynchronous write failure reported to the writer aborts its connection and is rethrown, the engine stays loaded, and unloads once", async () => {
  const events: string[] = []
  const { queue } = fakeQueue(events)
  const lifecycle = await startLifecycle(
    queue,
    {
      createHost: coreHost(events),
      serve: (_input, output, stop) =>
        new Promise<void>((resolve) => {
          stop.addEventListener("abort", () => resolve(), { once: true })
          output("reply")
        }),
    },
    WAIT_LABEL,
  )
  const error = await labelledRejectionOf(
    lifecycle.serve(
      framedInput([]),
      (_line, onFailure) => {
        queueMicrotask(() => onFailure(new Error("EPIPE")))
      },
      signal(),
    ),
    "connection with an asynchronous write failure",
  )
  expect((error as Error).message).toBe("the Claude Code server could not send an answer: EPIPE")
  expect(events).toEqual([])
  await within(Promise.all([lifecycle.unload(), lifecycle.unload()]), WAIT_LABEL)
  expect(events).toEqual(UNLOAD_EVENTS)
})

test("a failing connection rejects with its own error and unloads nothing; the unload after it reports its own failure and still closes the queue", async () => {
  const boom = new Error("run exploded")
  const events: string[] = []
  const { queue } = fakeQueue(events)
  const lifecycle = await startLifecycle(
    queue,
    {
      createHost: failingDisposeHost(events, new Error("session cleanup failed")),
      serve: () => Promise.reject(boom),
    },
    WAIT_LABEL,
  )
  const served = await labelledRejectionOf(
    lifecycle.serve(framedInput([]), noop, new AbortController().signal),
    "failing connection",
  )
  expect(served).toBe(boom)
  expect(events).not.toContain("queue.close")
  const unloaded = await labelledRejectionOf(lifecycle.unload(), "failing unload")
  expect(unloaded).toBeInstanceOf(AggregateError)
  expect((unloaded as Error).message).toContain("session cleanup failed")
  expect(events).toContain("queue.close")
})

test("an unload failure after a clean connection is reported and the queue still closes", async () => {
  const events: string[] = []
  const { queue } = fakeQueue(events)
  const lifecycle = await startLifecycle(
    queue,
    {
      createHost: failingDisposeHost(events, new Error("transcript store busy")),
      serve: () => Promise.resolve(),
    },
    WAIT_LABEL,
  )
  const error = await labelledRejectionOf(
    serveToUnload(lifecycle, framedInput([])),
    "clean connection with a failing unload",
  )
  expect(error).toBeInstanceOf(AggregateError)
  expect((error as Error).message).toContain("transcript store busy")
  expect(events).toContain("queue.close")
})

test("a failed host startup releases the bridge queue and rethrows the startup failure", async () => {
  const events: string[] = []
  const { queue } = fakeQueue(events)
  const startup = new Error("host refused to start")
  const error = await labelledRejectionOf(
    startClaudeServer(engineConfig(projectDirectory()), queue, {
      createHost: () => {
        throw startup
      },
      serve: serveUntilAborted(),
    }),
    "failing startup",
  )
  expect(error).toBe(startup)
  expect(events).toEqual(["queue.close"])
})

test("the makina_plan tool description on the direct host names no host", async () => {
  const parts = createClaudeHost(engineConfig(projectDirectory(), SESSION_ID))
  const unload = await withStateHome("claude-lifecycle-plan-", () =>
    startMakina(parts.host, { log: () => undefined }),
  )
  try {
    const plan = parts.tools().find((tool) => tool.name === "plan")
    expect(plan?.description).toContain("Call it directly with its arguments")
    expect(plan?.description).not.toMatch(HOST_WORDING)
  } finally {
    await unload()
  }
})

test("a task stage reaches the host's own listener first, then asks the mod to redraw; a closed queue's refusal is no error", async () => {
  const { queue, calls } = fakeQueue()
  const stage = { root: "/repo", plan: "0001-plan", task: "widget", stage: "gate", at: 1 }
  const heard: string[] = []
  redrawingStageListener((event) => {
    if (!("agent" in event)) {
      heard.push(`${event.task}:${event.stage}:${calls.length}`)
    }
  }, queue)(stage)
  expect(heard).toEqual(["widget:gate:0"])
  expect(calls).toEqual(["enqueue:ui.refresh"])
  redrawingStageListener(undefined, queue)(stage)
  expect(calls).toEqual(["enqueue:ui.refresh", "enqueue:ui.refresh"])
  const closed = newQueue()
  await closed.close()
  redrawingStageListener(undefined, closed)(stage)
  expect(queuedCount()).toBe(0)
})
