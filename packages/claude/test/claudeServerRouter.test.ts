import { expect, test } from "bun:test"
import { asRefusal } from "@makina/core/errorMessage.ts"
import { noop } from "@makina/core/noop.ts"
import { within } from "@makina/core/test/timing.ts"
import {
  BRIDGE_HELLO_TOOL,
  BRIDGE_REPLY_CALL,
  bridgeRefusal,
  MAX_PAYLOAD_BYTES,
} from "../src/bridgeProtocol.ts"
import { MAX_BRIDGE_CALLS_IN_FLIGHT } from "../src/callAdmission.ts"
import type { ClaudeHostParts, CreateClaudeHost } from "../src/contract.ts"
import { startClaudeServer } from "../src/lifecycle.ts"
import type { McpRouter } from "../src/mcpProtocol.ts"
import { LANE_FULL_MESSAGE, NO_SESSION_MESSAGE } from "../src/toolRouter.ts"
import {
  coreHost,
  engineConfig,
  fakeQueue,
  projectDirectory,
  serveUntilAborted,
  textOf,
  WAIT_LABEL,
} from "./claudeLifecycleFixtures.ts"
import { framedInput, signal } from "./claudeMcpHarness.ts"

/** The handler name the mod used to record on its acks; the engine treats it as an opaque string. */
const MOD_HANDLER = "makina-mod"

/**
 * Starts a lifecycle whose serve loop hands back its router, and serves one connection until
 * `finish`, which then unloads the engine. `tools` lists the core tools the host installed at
 * startup, and `bridgeCall` makes one of the mod's bridge calls on the engine.
 */
async function routedLifecycle(createHost: CreateClaudeHost, sessionId: string | undefined) {
  const { queue, calls } = fakeQueue()
  let captured: McpRouter | undefined
  let parts: ClaudeHostParts | undefined
  const lifecycle = await within(
    startClaudeServer(engineConfig(projectDirectory(), sessionId), queue, {
      createHost: (config) => {
        parts = createHost(config)
        return parts
      },
      serve: (input, output, stopSignal, router) => {
        captured = router
        return serveUntilAborted()(input, output, stopSignal, router)
      },
    }),
    WAIT_LABEL,
  )
  const controller = new AbortController()
  const serving = lifecycle.serve(framedInput([]), noop, controller.signal)
  if (!captured) {
    throw new Error("serve did not receive a router")
  }
  return {
    router: captured,
    bridgeCall: lifecycle.bridgeCall,
    queueCalls: calls,
    tools: () => parts?.tools() ?? [],
    finish: async () => {
      controller.abort()
      await within(serving, "connection after abort")
      await within(lifecycle.unload(), WAIT_LABEL)
    },
  }
}

test("the router lists host_hello as its one bridge tool, then the core tools the host registered", async () => {
  const { router, tools, finish } = await routedLifecycle(coreHost([]), "session-7")
  const registered = tools().map((tool) => tool.name)
  expect(registered.length).toBeGreaterThan(0)
  expect(router.list().map((definition) => definition.name)).toEqual([
    BRIDGE_HELLO_TOOL,
    ...registered,
  ])
  await finish()
})

test("every listed tool requires each field once and declares it, so Claude Code keeps the tool", async () => {
  const { router, finish } = await routedLifecycle(coreHost([]), "session-7")
  for (const { name, inputSchema } of router.list()) {
    const schema = inputSchema as { properties?: Record<string, unknown>; required?: string[] }
    const required = schema.required ?? []
    expect({ name, required: [...new Set(required)] }).toEqual({ name, required })
    expect({
      name,
      undeclared: required.filter((field) => !(field in (schema.properties ?? {}))),
    }).toEqual({
      name,
      undeclared: [],
    })
  }
  await finish()
})

test("a core tool call without a session id is refused through the router", async () => {
  const { router, tools, finish } = await routedLifecycle(coreHost([]), undefined)
  const [first] = tools().map((tool) => tool.name)
  expect(first).toBeDefined()
  const outcome = await within(router.call(first ?? "", {}, signal()), "refused core call")
  expect(outcome).toEqual({
    content: [{ type: "text", text: asRefusal(NO_SESSION_MESSAGE) }],
    isError: true,
  })
  await finish()
})

test("an unknown tool name is refused as an isError result, never thrown", async () => {
  const { router, finish } = await routedLifecycle(coreHost([]), "session-9")
  const outcome = await within(router.call("makina_nope", {}, signal()), "unknown tool")
  expect(outcome).toEqual({
    content: [{ type: "text", text: "unknown tool makina_nope" }],
    isError: true,
  })
  await finish()
})

test("a host_reply bridge call acks a well-formed reply and hands it to the queue", async () => {
  const { bridgeCall, queueCalls, finish } = await routedLifecycle(coreHost([]), "session-11")
  const outcome = await within(
    bridgeCall(BRIDGE_REPLY_CALL, { id: "0-1", payload: { handledBy: MOD_HANDLER } }),
    "host_reply ack",
  )
  expect(outcome).toEqual({ ok: true, id: "0-1", status: "acked" })
  expect(queueCalls).toEqual(["reply:0-1"])
  await finish()
})

test("a host_reply bridge call refuses a malformed body and never reaches the queue", async () => {
  const { bridgeCall, queueCalls, finish } = await routedLifecycle(coreHost([]), "session-12")
  const outcome = await within(
    bridgeCall(BRIDGE_REPLY_CALL, { id: "not a queue id", payload: null }),
    "malformed host_reply refusal",
  )
  expect(outcome).toEqual({
    ok: false,
    reason: "invalid-arguments",
    message: "refused: host_reply arguments invalid-arguments",
  })
  expect(queueCalls).toEqual([])
  await finish()
})

test("a host_reply bridge call refuses an oversize payload and never reaches the queue", async () => {
  const { bridgeCall, queueCalls, finish } = await routedLifecycle(coreHost([]), "session-13")
  const outcome = await within(
    bridgeCall(BRIDGE_REPLY_CALL, { id: "0-2", payload: { text: "x".repeat(MAX_PAYLOAD_BYTES) } }),
    "oversize host_reply refusal",
  )
  expect(outcome).toEqual({
    ok: false,
    reason: "payload-too-large",
    message: "refused: host_reply arguments payload-too-large",
  })
  expect(queueCalls).toEqual([])
  await finish()
})

test("host_hello through the router is refused in the bridge shape while the bridge lane is full", async () => {
  const { router, bridgeCall, finish } = await routedLifecycle(coreHost([]), "session-14")
  // Each bridge call takes its slot as it is made and none settles before host_hello is called, so the lane is full.
  const held = Array.from({ length: MAX_BRIDGE_CALLS_IN_FLIGHT }, (_call, index) =>
    bridgeCall(BRIDGE_REPLY_CALL, { id: `0-${index + 1}`, payload: null }),
  )
  const outcome = await within(router.call(BRIDGE_HELLO_TOOL, {}, signal()), "host_hello refusal")
  await within(Promise.all(held), "bridge calls in flight")
  expect(outcome.isError).toBe(true)
  expect(textOf(outcome)).toEqual(bridgeRefusal("lane-full", LANE_FULL_MESSAGE))
  await finish()
})
