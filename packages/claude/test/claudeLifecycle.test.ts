import { expect, test } from "bun:test"
import { startMakina } from "@makina/core/plugin.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { within } from "@makina/core/test/timing.ts"
import type { BridgeProducer } from "../src/bridgeQueue.ts"
import { createClaudeHost } from "../src/host.ts"
import { type ClaudeServerDeps, startClaudeServer } from "../src/lifecycle.ts"
import { settleTo } from "./claudeBridgeQueueHarness.ts"
import {
  coreHost,
  engineConfig,
  failingDisposeHost,
  fakeQueue,
  projectDirectory,
  serveUntilAborted,
  WAIT_LABEL,
} from "./claudeLifecycleFixtures.ts"
import { framedInput, SESSION_ID, signal } from "./claudeMcpHarness.ts"

/** Words a host name appears under; the direct host's plan description must carry none of them. */
const HOST_WORDING = /opencode|code mode/iu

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
  const running = lifecycle.run(framedInput([]), () => undefined, controller.signal)
  controller.abort()
  await within(running, "run after abort")
  expect(events).toEqual(["sessions.dispose:start", "sessions.dispose:end", "queue.close"])
})

test("a run that starts with an aborted signal unloads at once and resolves", async () => {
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
  await within(
    lifecycle.run(framedInput([]), () => undefined, aborted.signal),
    "aborted run",
  )
  expect(events).toEqual(["sessions.dispose:start", "sessions.dispose:end", "queue.close"])
})

test("a failed reply write unloads once, aborts the run and rethrows the write failure", async () => {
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
    lifecycle.run(
      framedInput([]),
      () => {
        throw new Error("EPIPE")
      },
      signal(),
    ),
    "run with a failed write",
  )
  expect((error as Error).message).toBe("the Claude Code server could not send an answer: EPIPE")
  expect(events.filter((event) => event === "sessions.dispose:start")).toHaveLength(1)
  expect(events).toContain("queue.close")
})

test("an asynchronous write failure reported to the writer unloads once and rethrows it", async () => {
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
    lifecycle.run(
      framedInput([]),
      (_line, onFailure) => {
        queueMicrotask(() => onFailure(new Error("EPIPE")))
      },
      signal(),
    ),
    "run with an asynchronous write failure",
  )
  expect((error as Error).message).toBe("the Claude Code server could not send an answer: EPIPE")
  expect(events.filter((event) => event === "sessions.dispose:start")).toHaveLength(1)
  expect(events).toContain("queue.close")
})

test("a failing run keeps its own error when the cleanup also fails", async () => {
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
  const error = await labelledRejectionOf(
    lifecycle.run(framedInput([]), () => undefined, new AbortController().signal),
    "failing run",
  )
  expect(error).toBeInstanceOf(AggregateError)
  expect((error as AggregateError).cause).toBe(boom)
  expect((error as AggregateError).message).toBe("run exploded")
  expect(events).toContain("queue.close")
})

test("a cleanup failure after a clean serve is reported and the queue still closes", async () => {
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
    lifecycle.run(framedInput([]), () => undefined, new AbortController().signal),
    "clean run with failing cleanup",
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
