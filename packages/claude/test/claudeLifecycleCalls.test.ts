import { expect, test } from "bun:test"
import { asRefusal } from "@makina/core/errorMessage.ts"
import type { MakinaTool } from "@makina/core/pluginContract.ts"
import { within } from "@makina/core/test/timing.ts"
import { BRIDGE_REPLY_CALL, bridgeRefusal } from "../src/bridgeProtocol.ts"
import { parseHostReplyResult } from "../src/bridgeReplies.ts"
import { MAX_BRIDGE_CALLS_IN_FLIGHT, MAX_CORE_CALLS_IN_FLIGHT } from "../src/callAdmission.ts"
import { createEngineInstallations, engineHostParts } from "../src/host.ts"
import { startClaudeServer } from "../src/lifecycle.ts"
import { callCoreTool, LANE_FULL_MESSAGE } from "../src/toolRouter.ts"
import {
  engineConfig,
  fakeQueue,
  probeTool,
  projectDirectory,
  serveToUnload,
  serveUntilAborted,
  WAIT_LABEL,
} from "./claudeLifecycleFixtures.ts"
import { framedInput, signal } from "./claudeMcpHarness.ts"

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
  const installations = createEngineInstallations()
  installations.install([blocking])
  let refused: unknown
  let settled: unknown[] = []
  const lifecycle = await within(
    startClaudeServer(engineConfig(projectDirectory(), "session-lane"), queue, {
      createHost: (config) => engineHostParts(config, installations),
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
  await within(serveToUnload(lifecycle, framedInput([])), "lane connection")
  expect(refused).toEqual({
    content: [
      {
        type: "text",
        text: asRefusal(LANE_FULL_MESSAGE),
      },
    ],
    isError: true,
  })
  expect(settled).toHaveLength(MAX_CORE_CALLS_IN_FLIGHT)
  for (const outcome of settled) {
    expect(outcome).toEqual({ content: [{ type: "text", text: "released" }], isError: false })
  }
})

test("a bridge call past its lane limit is refused at once in the bridge shape the mod retries on, and the calls in flight still settle", async () => {
  const { queue, calls } = fakeQueue()
  const lifecycle = await within(
    startClaudeServer(engineConfig(projectDirectory(), "session-bridge-lane"), queue, {
      createHost: (config) => engineHostParts(config, createEngineInstallations()),
      serve: serveUntilAborted(),
    }),
    WAIT_LABEL,
  )
  const reply = (sequence: number) =>
    lifecycle.bridgeCall(BRIDGE_REPLY_CALL, { id: `0-${sequence}`, payload: null })
  // Each call takes its slot as it is made and none settles before the next is made, so the last finds the lane full.
  const held = Array.from({ length: MAX_BRIDGE_CALLS_IN_FLIGHT }, (_call, index) =>
    reply(index + 1),
  )
  const refused = await within(reply(MAX_BRIDGE_CALLS_IN_FLIGHT + 1), "refused bridge call")
  const settled = await within(Promise.all(held), "bridge calls in flight")
  await within(lifecycle.unload(), WAIT_LABEL)
  expect(parseHostReplyResult(refused)).toEqual(bridgeRefusal("lane-full", LANE_FULL_MESSAGE))
  expect(settled.map((result) => result.ok)).toEqual(held.map(() => true))
  expect(calls.filter((call) => call.startsWith("reply:"))).toHaveLength(MAX_BRIDGE_CALLS_IN_FLIGHT)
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
