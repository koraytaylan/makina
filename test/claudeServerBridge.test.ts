import { expect, test } from "bun:test"
import { Readable } from "node:stream"
import type { HostCommandEntry } from "../src/claude/bridgeProtocol.ts"
import {
  BRIDGE_POLL_TOOL,
  BRIDGE_POLL_WAIT_MS,
  BRIDGE_REPLY_TOOL,
  BRIDGE_STATUS_TOOL,
  MAX_PAYLOAD_BYTES,
} from "../src/claude/bridgeProtocol.ts"
import { createBridgeQueue } from "../src/claude/bridgeQueue.ts"
import { createCommandRegistry } from "../src/claude/commandRegistry.ts"
import type {
  ClaudeHostParts,
  CreateClaudeHost,
  McpToolCallResult,
} from "../src/claude/contract.ts"
import { startClaudeServer } from "../src/claude/lifecycle.ts"
import type { FramedLine } from "../src/claude/mcpMessages.ts"
import type { McpRouter } from "../src/claude/mcpProtocol.ts"
import { serveMcp } from "../src/claude/mcpServe.ts"
import { MOD_HANDLER } from "../src/claude/register.ts"
import { createMainSessionFacts, UNAUTHORIZED_MESSAGE } from "../src/claude/roleRegistry.ts"
import { BRIDGE_TOOL_DEFINITIONS, NO_SESSION_MESSAGE, routeCall } from "../src/claude/toolRouter.ts"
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
import { BRIDGE_TEST_TOKEN, framedInput, initializeRequest, signal } from "./claudeMcpHarness.ts"
import { within } from "./timing.ts"

/** Longest the input-end unload may take; a poll held for BRIDGE_POLL_WAIT_MS must not be waited out. */
const INPUT_END_BUDGET_MS = 5000
/** The initialize request the MCP client sends first. */
const INITIALIZE = initializeRequest(1)

/** The bridge context routeCall takes, as the lifecycle builds it. */
type BridgeCallContext = Parameters<typeof routeCall>[0]

/** One bridge call through the router with the bridge token; bridge tools never read the core session. */
function bridgeCall(
  queue: ReturnType<typeof fakeQueue>["queue"],
  name: string,
  args: unknown,
  commands = createCommandRegistry(),
): Promise<McpToolCallResult> {
  const context: BridgeCallContext = {
    token: BRIDGE_TEST_TOKEN,
    queue,
    commands,
    facts: createMainSessionFacts(),
  }
  return routeCall(
    context,
    { tools: () => [], sessionId: undefined, signal: signal() },
    { name, args, cancel: signal() },
  )
}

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

test("host_status with a missing token is refused and never reads the queue", async () => {
  const { queue, calls } = fakeQueue()
  const result = await bridgeCall(queue, BRIDGE_STATUS_TOOL, {})
  expect(result.isError).toBe(true)
  expect(textOf(result)).toEqual({
    ok: false,
    reason: "unauthorized",
    message: UNAUTHORIZED_MESSAGE,
  })
  expect(calls).toEqual([])
})

test("host_poll with a wrong token is refused and never reaches the queue", async () => {
  const { queue, calls } = fakeQueue()
  const result = await bridgeCall(queue, BRIDGE_POLL_TOOL, {
    waitMs: 0,
    loopId: "loop-1",
    token: "not-the-token",
  })
  expect(result.isError).toBe(true)
  expect(textOf(result)).toMatchObject({ ok: false, reason: "unauthorized" })
  expect(calls).toEqual([])
})

test("host_reply with a wrong token is refused and acks nothing", async () => {
  const { queue, calls } = fakeQueue()
  const result = await bridgeCall(queue, BRIDGE_REPLY_TOOL, {
    id: "0-1",
    payload: null,
    token: `${BRIDGE_TEST_TOKEN}-extra`,
  })
  expect(result.isError).toBe(true)
  expect(textOf(result)).toMatchObject({ ok: false, reason: "unauthorized" })
  expect(calls).toEqual([])
})

test("host_status with the right token reports the commands the core registered", async () => {
  const { queue } = fakeQueue()
  const commands = createCommandRegistry()
  commands.register([
    { name: "makina-plan", description: "plan", execute: () => Promise.resolve() },
  ])
  const result = await bridgeCall(queue, BRIDGE_STATUS_TOOL, { token: BRIDGE_TEST_TOKEN }, commands)
  expect(result.isError).toBe(false)
  const expected: HostCommandEntry[] = [{ name: "makina-plan", description: "plan" }]
  expect(textOf(result)).toMatchObject({ ok: true, queued: 0, closed: false, commands: expected })
})

test("a duplicate command is refused and the registry keeps the first entry", () => {
  const commands = createCommandRegistry()
  commands.register([
    { name: "makina-plan", description: "first", execute: () => Promise.resolve() },
  ])
  expect(() =>
    commands.register([
      { name: "makina-stop", description: "stop", execute: () => Promise.resolve() },
      { name: "makina-plan", description: "second", execute: () => Promise.resolve() },
    ]),
  ).toThrow("command makina-plan is already registered")
  expect(commands.list()).toEqual([{ name: "makina-plan", description: "first" }])
})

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

test("host_poll with an out-of-range wait is refused by the parser, not clamped", async () => {
  const { queue, calls } = fakeQueue()
  const result = await bridgeCall(queue, BRIDGE_POLL_TOOL, {
    waitMs: Number.MAX_SAFE_INTEGER,
    loopId: "loop-1",
    token: BRIDGE_TEST_TOKEN,
  })
  expect(result.isError).toBe(true)
  expect(textOf(result)).toMatchObject({ ok: false, reason: "invalid-arguments" })
  expect(calls).toEqual([])
})

test("input end starts the unload, so a held host_poll is answered closed well inside its wait", async () => {
  const queue = createBridgeQueue()
  const replies: string[] = []
  const lifecycle = await within(
    startClaudeServer(engineConfig(projectDirectory(), "session-5"), queue, {
      createHost: coreHost([]),
      serve: serveMcp,
    }),
    WAIT_LABEL,
  )
  const poll = JSON.stringify({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: BRIDGE_POLL_TOOL,
      arguments: { waitMs: BRIDGE_POLL_WAIT_MS, loopId: "loop-1", token: BRIDGE_TEST_TOKEN },
    },
  })
  const input: FramedLine[] = [
    { kind: "line", text: INITIALIZE },
    { kind: "line", text: poll },
  ]
  await within(
    lifecycle.run(Readable.from(input), (line) => replies.push(line), new AbortController().signal),
    "input end run",
    INPUT_END_BUDGET_MS,
  )
  const answer = replies.map((line) => JSON.parse(line)).find((reply) => reply.id === 2)
  expect(JSON.parse(answer.result.content[0].text)).toEqual({ ok: true, items: [], closed: true })
})
