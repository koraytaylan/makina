import { expect, test } from "bun:test"
import { createCommandRegistry } from "../src/claude/commandRegistry.ts"
import { callCoreTool, recordingHost, startClaudeServer } from "../src/claude/lifecycle.ts"
import type { MakinaHost, MakinaTool } from "../src/plugin.ts"
import {
  coreHost,
  deferred,
  emptyInput,
  engineConfig,
  failingDisposeHost,
  fakeQueue,
  liveSignal,
  probeTool,
  projectDirectory,
  serveUntilAborted,
  WAIT_LABEL,
} from "./claude-server-lifecycle-fixtures.ts"
import { within } from "./timing.ts"

/** Time the successor is given to start while its predecessor still drains. */
const SUCCESSOR_HOLD_MS = 20

/** The rejection an awaited promise settles with, or a marker error when it resolves. */
function rejectionOf(work: Promise<unknown>, label: string): Promise<unknown> {
  return within(
    work.then(
      () => new Error(`${label} resolved`),
      (caught: unknown) => caught,
    ),
    label,
  )
}

test("unload disposes sessions before the bridge queue closes, after the abort", async () => {
  const events: string[] = []
  const { queue } = fakeQueue(events)
  const lifecycle = await within(
    startClaudeServer(engineConfig(projectDirectory()), queue, {
      createHost: () => coreHost(events),
      serve: serveUntilAborted(),
    }),
    WAIT_LABEL,
  )
  const controller = new AbortController()
  const running = lifecycle.run(emptyInput(), () => undefined, controller.signal)
  controller.abort()
  await within(running, "run after abort")
  expect(events).toEqual(["sessions.dispose:start", "sessions.dispose:end", "queue.close"])
})

test("a run that starts with an aborted signal unloads at once and resolves", async () => {
  const events: string[] = []
  const { queue } = fakeQueue(events)
  const lifecycle = await within(
    startClaudeServer(engineConfig(projectDirectory()), queue, {
      createHost: () => coreHost(events),
      serve: serveUntilAborted(),
    }),
    WAIT_LABEL,
  )
  const aborted = new AbortController()
  aborted.abort()
  await within(
    lifecycle.run(emptyInput(), () => undefined, aborted.signal),
    "aborted run",
  )
  expect(events).toEqual(["sessions.dispose:start", "sessions.dispose:end", "queue.close"])
})

test("an unload called twice shares one teardown and runs it once", async () => {
  const events: string[] = []
  const { queue } = fakeQueue(events)
  const lifecycle = await within(
    startClaudeServer(engineConfig(projectDirectory()), queue, {
      createHost: () => coreHost(events),
      serve: serveUntilAborted(),
    }),
    WAIT_LABEL,
  )
  const first = lifecycle.unload()
  const second = lifecycle.unload()
  expect(second).toBe(first)
  await within(first, "first unload")
  await within(lifecycle.unload(), "repeated unload")
  expect(events.filter((event) => event === "sessions.dispose:start")).toHaveLength(1)
  expect(events.filter((event) => event === "queue.close")).toHaveLength(1)
})

test("a successor for the same project waits until its draining predecessor finishes", async () => {
  const directory = projectDirectory()
  const events: string[] = []
  const gate = deferred()
  const { queue: predecessorQueue } = fakeQueue(events)
  const predecessor = await within(
    startClaudeServer(engineConfig(directory), predecessorQueue, {
      createHost: () => coreHost(events, gate),
      serve: serveUntilAborted(),
    }),
    WAIT_LABEL,
  )
  const predecessorUnload = predecessor.unload()
  let successorBuilt = false
  const { queue: successorQueue } = fakeQueue(events)
  const successor = startClaudeServer(engineConfig(directory), successorQueue, {
    createHost: () => {
      successorBuilt = true
      return coreHost(events)
    },
    serve: serveUntilAborted(),
  })
  // Bounded hold: the successor must still be waiting while the predecessor's sessions stay open.
  await new Promise((resolve) => setTimeout(resolve, SUCCESSOR_HOLD_MS))
  expect(successorBuilt).toBe(false)
  gate.release()
  await within(predecessorUnload, "predecessor unload")
  const started = await within(successor, "successor start")
  expect(successorBuilt).toBe(true)
  await within(started.unload(), "successor unload")
})

test("a failing run keeps its own error when the cleanup also fails", async () => {
  const boom = new Error("run exploded")
  const events: string[] = []
  const { queue } = fakeQueue(events)
  const lifecycle = await within(
    startClaudeServer(engineConfig(projectDirectory()), queue, {
      createHost: () => failingDisposeHost(events, new Error("session cleanup failed")),
      serve: () => Promise.reject(boom),
    }),
    WAIT_LABEL,
  )
  const error = await rejectionOf(
    lifecycle.run(emptyInput(), () => undefined, new AbortController().signal),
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
  const lifecycle = await within(
    startClaudeServer(engineConfig(projectDirectory()), queue, {
      createHost: () => failingDisposeHost(events, new Error("transcript store busy")),
      serve: () => Promise.resolve(),
    }),
    WAIT_LABEL,
  )
  const error = await rejectionOf(
    lifecycle.run(emptyInput(), () => undefined, new AbortController().signal),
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
  const error = await rejectionOf(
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

test("a core tool call with a session id runs the tool with that id and its signal", async () => {
  let observed: string | undefined
  let observedSignal: AbortSignal | undefined
  const probe = probeTool("probed", (calledSession, calledSignal) => {
    observed = calledSession
    observedSignal = calledSignal
  })
  const tools = new Map([["makina_probe", probe]])
  const signal = liveSignal()
  const outcome = await within(
    callCoreTool({ tools, sessionId: "session-7", signal }, "makina_probe", { x: 1 }),
    "probe call",
  )
  expect(outcome).toEqual({ content: [{ type: "text", text: "probed" }], isError: false })
  expect(observed).toBe("session-7")
  expect(observedSignal).toBe(signal)
})

test("a core tool that answers with a refusal is an isError result", async () => {
  const probe = probeTool("refused: plan is missing", () => undefined)
  const outcome = await callCoreTool(
    { tools: new Map([["makina_probe", probe]]), sessionId: "session-7", signal: liveSignal() },
    "makina_probe",
    {},
  )
  expect(outcome).toEqual({
    content: [{ type: "text", text: "refused: plan is missing" }],
    isError: true,
  })
})

test("a core tool that throws is reported as an isError result naming the tool", async () => {
  const failing: MakinaTool = {
    name: "makina_probe",
    description: "probe",
    input: { type: "object" },
    execute: () => Promise.reject(new Error("kaboom")),
  }
  const outcome = await callCoreTool(
    { tools: new Map([["makina_probe", failing]]), sessionId: "session-7", signal: liveSignal() },
    "makina_probe",
    {},
  )
  expect(outcome).toEqual({
    content: [{ type: "text", text: "makina_probe failed: kaboom" }],
    isError: true,
  })
})

test("a core tool call without a session id is refused before the tool runs", async () => {
  let ran = false
  const probe = probeTool("ran", () => {
    ran = true
  })
  const outcome = await callCoreTool(
    { tools: new Map([["makina_probe", probe]]), sessionId: undefined, signal: liveSignal() },
    "makina_probe",
    {},
  )
  expect(outcome.isError).toBe(true)
  expect(ran).toBe(false)
})

test("a tool name registered twice is refused without touching the host", async () => {
  const tools = new Map<string, MakinaTool>()
  let hostCalls = 0
  const base = coreHost([])
  const host: MakinaHost = {
    ...base,
    registerTools: (definitions) => {
      hostCalls += 1
      return base.registerTools(definitions)
    },
  }
  const probe = probeTool("one", () => undefined)
  const error = await within(
    recordingHost(host, tools, createCommandRegistry())
      .registerTools([probe, probe])
      .then(
        () => new Error("registration resolved"),
        (caught: unknown) => caught,
      ),
    "duplicate registration",
  )
  expect((error as Error).message).toBe("tool makina_probe is already registered")
  expect(hostCalls).toBe(0)
  expect(tools.size).toBe(0)
})
