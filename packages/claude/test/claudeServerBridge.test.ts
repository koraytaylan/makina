import { expect, test } from "bun:test"
import { Readable } from "node:stream"
import { PLAN_COMMAND_NAME, STOP_COMMAND_NAME } from "@makina/core/commandText.ts"
import { noop } from "@makina/core/noop.ts"
import { within } from "@makina/core/test/timing.ts"
import { BRIDGE_HELLO_TOOL } from "../src/bridgeProtocol.ts"
import { createBridgeQueue } from "../src/bridgeQueue.ts"
import { createCallAdmission } from "../src/callAdmission.ts"
import { createCommandRegistry } from "../src/commandRegistry.ts"
import { startClaudeServer } from "../src/lifecycle.ts"
import type { FramedLine } from "../src/mcpMessages.ts"
import type { McpRouter } from "../src/mcpProtocol.ts"
import { serveMcp } from "../src/mcpServe.ts"
import { createMainSessionFacts, createRoleCredentials } from "../src/roleRegistry.ts"
import { serverRouter } from "../src/toolRouter.ts"
import { recordingSubscriber } from "./claudeBridgeQueueHarness.ts"
import { ENGINE_TEST_ENDPOINT } from "./claudeFakeEngine.ts"
import {
  coreHost,
  engineConfig,
  fakeQueue,
  projectDirectory,
  textOf,
  WAIT_LABEL,
} from "./claudeLifecycleFixtures.ts"
import { initializeRequest, signal } from "./claudeMcpHarness.ts"

/** Longest a connection's end or the unload may take; neither waits on anything the mod holds. */
const SETTLE_BUDGET_MS = 5000
/** The initialize request the MCP client sends first. */
const INITIALIZE = initializeRequest(1)

/** The router one MCP connection is served through, over `queue`, as the lifecycle builds it. */
function mcpRouter(queue: ReturnType<typeof fakeQueue>["queue"]): McpRouter {
  const config = engineConfig(projectDirectory())
  const parts = coreHost([])(config)
  return serverRouter(
    {
      config,
      parts,
      bridge: {
        endpoint: config.endpoint,
        queue,
        commands: parts.commands,
        facts: createMainSessionFacts(),
        command: { projectDir: config.projectDir },
        roleEvent: () => ({ ok: true }),
      },
      admission: createCallAdmission(),
      roles: createRoleCredentials(),
    },
    signal(),
  )
}

test("host_hello answers where the engine server listens and keeps its credential, without a token, and never reads the queue", async () => {
  const { queue, calls } = fakeQueue()
  const result = await mcpRouter(queue).call(BRIDGE_HELLO_TOOL, {}, signal())
  expect(result.isError).toBe(false)
  expect(textOf(result)).toEqual({ ok: true, ...ENGINE_TEST_ENDPOINT })
  expect(calls).toEqual([])
})

test("a duplicate command is refused and the registry keeps the first entry", () => {
  const commands = createCommandRegistry()
  commands.register([
    { name: PLAN_COMMAND_NAME, description: "first", execute: () => Promise.resolve() },
  ])
  expect(() =>
    commands.register([
      { name: STOP_COMMAND_NAME, description: "stop", execute: () => Promise.resolve() },
      { name: PLAN_COMMAND_NAME, description: "second", execute: () => Promise.resolve() },
    ]),
  ).toThrow(`command ${PLAN_COMMAND_NAME} is already registered`)
  expect(commands.list()).toEqual([{ name: PLAN_COMMAND_NAME, description: "first" }])
})

test("a connection's end leaves the mod's subscription attached, and the unload ends it as closed at once", async () => {
  const queue = createBridgeQueue()
  const lifecycle = await within(
    startClaudeServer(engineConfig(projectDirectory(), "session-5"), queue, {
      createHost: coreHost([]),
      serve: serveMcp,
    }),
    WAIT_LABEL,
  )
  const { ends, subscriber } = recordingSubscriber()
  lifecycle.subscribe(subscriber)
  const input: FramedLine[] = [{ kind: "line", text: INITIALIZE }]
  await within(
    lifecycle.serve(Readable.from(input), noop, new AbortController().signal),
    "connection end",
    SETTLE_BUDGET_MS,
  )
  expect(ends).toEqual([])
  await within(lifecycle.unload(), "unload", SETTLE_BUDGET_MS)
  expect(ends).toEqual(["closed"])
})
