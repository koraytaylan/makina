import { expect, test } from "bun:test"
import { BRIDGE_REPLY_TOOL, MAX_PAYLOAD_BYTES } from "../src/claude/bridgeProtocol.ts"
import { BRIDGE_TOOL_DEFINITIONS } from "../src/claude/bridgeToolDefinitions.ts"
import type { ClaudeHostParts, CreateClaudeHost } from "../src/claude/contract.ts"
import { startClaudeServer } from "../src/claude/lifecycle.ts"
import type { McpRouter } from "../src/claude/mcpProtocol.ts"
import { NO_SESSION_MESSAGE } from "../src/claude/toolRouter.ts"
import { asRefusal } from "../src/errorMessage.ts"
import {
  coreHost,
  engineConfig,
  fakeQueue,
  projectDirectory,
  serveUntilAborted,
  textOf,
  WAIT_LABEL,
} from "./claudeLifecycleFixtures.ts"
import { BRIDGE_TEST_TOKEN, framedInput, signal } from "./claudeMcpHarness.ts"
import { within } from "./timing.ts"

/** The handler name the mod used to record on its acks; the engine treats it as an opaque string. */
const MOD_HANDLER = "makina-mod"

/**
 * Starts a lifecycle whose serve loop hands back its router, and runs it until `finish`. `tools`
 * lists the core tools the host installed at startup.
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
  const running = lifecycle.run(framedInput([]), () => undefined, controller.signal)
  if (!captured) {
    throw new Error("serve did not receive a router")
  }
  return {
    router: captured,
    queueCalls: calls,
    tools: () => parts?.tools() ?? [],
    finish: async () => {
      controller.abort()
      await within(running, "run after abort")
    },
  }
}

test("the router lists the bridge tools first, then the core tools the host registered", async () => {
  const { router, tools, finish } = await routedLifecycle(coreHost([]), "session-7")
  const registered = tools().map((tool) => tool.name)
  expect(registered.length).toBeGreaterThan(0)
  expect(router.list().map((definition) => definition.name)).toEqual([
    ...BRIDGE_TOOL_DEFINITIONS.map((definition) => definition.name),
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

test("host_reply through the router acks a well-formed reply and hands it to the queue", async () => {
  const { router, queueCalls, finish } = await routedLifecycle(coreHost([]), "session-11")
  const outcome = await within(
    router.call(
      BRIDGE_REPLY_TOOL,
      { id: "0-1", payload: { handledBy: MOD_HANDLER }, token: BRIDGE_TEST_TOKEN },
      signal(),
    ),
    "host_reply ack",
  )
  expect(outcome.isError).toBe(false)
  expect(textOf(outcome)).toEqual({ ok: true, id: "0-1", status: "acked" })
  expect(queueCalls).toEqual(["reply:0-1"])
  await finish()
})

test("host_reply through the router refuses malformed arguments and never reaches the queue", async () => {
  const { router, queueCalls, finish } = await routedLifecycle(coreHost([]), "session-12")
  const outcome = await within(
    router.call(
      BRIDGE_REPLY_TOOL,
      { id: "not a queue id", payload: null, token: BRIDGE_TEST_TOKEN },
      signal(),
    ),
    "malformed host_reply refusal",
  )
  expect(outcome.isError).toBe(true)
  expect(outcome.content).toEqual([
    {
      type: "text",
      text: JSON.stringify({
        ok: false,
        reason: "invalid-arguments",
        message: "refused: host_reply arguments invalid-arguments",
      }),
    },
  ])
  expect(queueCalls).toEqual([])
  await finish()
})

test("host_reply through the router refuses an oversize payload and never reaches the queue", async () => {
  const { router, queueCalls, finish } = await routedLifecycle(coreHost([]), "session-13")
  const outcome = await within(
    router.call(
      BRIDGE_REPLY_TOOL,
      {
        id: "0-2",
        payload: { text: "x".repeat(MAX_PAYLOAD_BYTES) },
        token: BRIDGE_TEST_TOKEN,
      },
      signal(),
    ),
    "oversize host_reply refusal",
  )
  expect(outcome.isError).toBe(true)
  expect(textOf(outcome)).toEqual({
    ok: false,
    reason: "payload-too-large",
    message: "refused: host_reply arguments payload-too-large",
  })
  expect(queueCalls).toEqual([])
  await finish()
})
