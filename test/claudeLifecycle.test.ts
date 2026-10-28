import { expect, test } from "bun:test"
import { MAX_CORE_CALLS_IN_FLIGHT } from "../src/claude/callAdmission.ts"
import { createCommandRegistry } from "../src/claude/commandRegistry.ts"
import type { ClaudeHostParts } from "../src/claude/contract.ts"
import { callCoreTool, startClaudeServer } from "../src/claude/lifecycle.ts"
import type { MakinaTool } from "../src/plugin.ts"
import { settleTo } from "./claudeBridgeHarness.ts"
import {
  coreHost,
  coreMakinaHost,
  emptyInput,
  engineConfig,
  failingDisposeHost,
  fakeQueue,
  probeTool,
  projectDirectory,
  serveUntilAborted,
  WAIT_LABEL,
} from "./claudeLifecycleFixtures.ts"
import { signal } from "./claudeMcpHarness.ts"
import { within } from "./timing.ts"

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

test("a failed reply write unloads once, aborts the run and rethrows the write failure", async () => {
  const events: string[] = []
  const { queue } = fakeQueue(events)
  const lifecycle = await within(
    startClaudeServer(engineConfig(projectDirectory()), queue, {
      createHost: () => coreHost(events),
      serve: (_input, output, stop) =>
        new Promise<void>((resolve) => {
          stop.addEventListener("abort", () => resolve(), { once: true })
          output("reply")
        }),
    }),
    WAIT_LABEL,
  )
  const error = await labelledRejectionOf(
    lifecycle.run(
      emptyInput(),
      () => {
        throw new Error("EPIPE")
      },
      signal(),
    ),
    "run with a failed write",
  )
  expect((error as Error).message).toBe("claude server could not write a reply: EPIPE")
  expect(events.filter((event) => event === "sessions.dispose:start")).toHaveLength(1)
  expect(events).toContain("queue.close")
})

test("an asynchronous write failure reported to the writer unloads once and rethrows it", async () => {
  const events: string[] = []
  const { queue } = fakeQueue(events)
  const lifecycle = await within(
    startClaudeServer(engineConfig(projectDirectory()), queue, {
      createHost: () => coreHost(events),
      serve: (_input, output, stop) =>
        new Promise<void>((resolve) => {
          stop.addEventListener("abort", () => resolve(), { once: true })
          output("reply")
        }),
    }),
    WAIT_LABEL,
  )
  const error = await labelledRejectionOf(
    lifecycle.run(
      emptyInput(),
      (_line, onFailure) => {
        queueMicrotask(() => onFailure(new Error("EPIPE")))
      },
      signal(),
    ),
    "run with an asynchronous write failure",
  )
  expect((error as Error).message).toBe("claude server could not write a reply: EPIPE")
  expect(events.filter((event) => event === "sessions.dispose:start")).toHaveLength(1)
  expect(events).toContain("queue.close")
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
  const error = await labelledRejectionOf(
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
  const error = await labelledRejectionOf(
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

test("a core call past its lane limit is refused at once, and the held calls still settle", async () => {
  const events: string[] = []
  const { queue } = fakeQueue(events)
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const blocking: MakinaTool = {
    name: "makina_block",
    description: "holds until released",
    input: { type: "object" },
    execute: async () => {
      await gate
      return { content: "released" }
    },
  }
  const base = coreMakinaHost(events)
  const parts: ClaudeHostParts = {
    host: base,
    tools: () => [blocking],
    commands: createCommandRegistry(),
  }
  let refused: unknown
  let settled: unknown[] = []
  const lifecycle = await within(
    startClaudeServer(engineConfig(projectDirectory(), "session-lane"), queue, {
      createHost: () => parts,
      serve: async (_input, _output, stop, router) => {
        const held = Array.from({ length: MAX_CORE_CALLS_IN_FLIGHT }, () =>
          router.call("makina_block", {}, stop),
        )
        refused = await router.call("makina_block", {}, stop)
        release()
        settled = await Promise.all(held)
      },
    }),
    WAIT_LABEL,
  )
  await within(
    lifecycle.run(emptyInput(), () => undefined, signal()),
    "lane run",
  )
  expect(refused).toEqual({
    content: [
      {
        type: "text",
        text: "refused: too many calls to this tool are in flight; retry once one settles",
      },
    ],
    isError: true,
  })
  expect(settled).toHaveLength(MAX_CORE_CALLS_IN_FLIGHT)
  for (const outcome of settled) {
    expect(outcome).toEqual({ content: [{ type: "text", text: "released" }], isError: false })
  }
})

test("a core tool call with a session id runs the tool with that id and its signal", async () => {
  let observed: string | undefined
  let observedSignal: AbortSignal | undefined
  const probe = probeTool("probed", (calledSession, calledSignal) => {
    observed = calledSession
    observedSignal = calledSignal
  })
  const callerSignal = signal()
  const outcome = await within(
    callCoreTool(
      { tools: () => [probe], sessionId: "session-7", signal: callerSignal },
      "makina_probe",
      {
        x: 1,
      },
    ),
    "probe call",
  )
  expect(outcome).toEqual({ content: [{ type: "text", text: "probed" }], isError: false })
  expect(observed).toBe("session-7")
  expect(observedSignal).toBe(callerSignal)
})

test.each([
  ["a refused start", "Makina factory refused to start: plugin is unloading"],
  ["a failed start", "Makina factory failed: disk is full"],
])(
  "a core tool that marks %s as failed is an isError result even as plain text",
  async (_kind, content) => {
    const failing: MakinaTool = {
      name: "makina_probe",
      description: "probe",
      input: { type: "object" },
      execute: () => Promise.resolve({ content, failed: true }),
    }
    const outcome = await within(
      callCoreTool(
        { tools: () => [failing], sessionId: "session-7", signal: signal() },
        "makina_probe",
        {},
      ),
      "failed start call",
    )
    expect(outcome).toEqual({ content: [{ type: "text", text: content }], isError: true })
  },
)

test("a core tool that answers with a refusal is an isError result", async () => {
  const probe = probeTool("refused: plan is missing", () => undefined)
  const outcome = await callCoreTool(
    { tools: () => [probe], sessionId: "session-7", signal: signal() },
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
    { tools: () => [failing], sessionId: "session-7", signal: signal() },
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
    { tools: () => [probe], sessionId: undefined, signal: signal() },
    "makina_probe",
    {},
  )
  expect(outcome.isError).toBe(true)
  expect(ran).toBe(false)
})
