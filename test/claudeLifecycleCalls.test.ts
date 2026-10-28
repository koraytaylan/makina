import { expect, test } from "bun:test"
import { MAX_CORE_CALLS_IN_FLIGHT } from "../src/claude/callAdmission.ts"
import { createCommandRegistry } from "../src/claude/commandRegistry.ts"
import type { ClaudeHostParts } from "../src/claude/contract.ts"
import { callCoreTool, startClaudeServer } from "../src/claude/lifecycle.ts"
import type { MakinaTool } from "../src/plugin.ts"
import {
  coreMakinaHost,
  engineConfig,
  fakeQueue,
  probeTool,
  projectDirectory,
  WAIT_LABEL,
} from "./claudeLifecycleFixtures.ts"
import { framedInput, signal } from "./claudeMcpHarness.ts"
import { within } from "./timing.ts"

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
    lifecycle.run(framedInput([]), () => undefined, signal()),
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
