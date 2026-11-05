import { expect, test } from "bun:test"
import { Readable } from "node:stream"
import type { HostCommandEntry } from "../src/claude/bridgeProtocol.ts"
import {
  BRIDGE_HELLO_TOOL,
  BRIDGE_POLL_TOOL,
  BRIDGE_POLL_WAIT_MS,
  BRIDGE_REPLY_TOOL,
  BRIDGE_STATUS_TOOL,
} from "../src/claude/bridgeProtocol.ts"
import { createBridgeQueue } from "../src/claude/bridgeQueue.ts"
import { createCommandRegistry } from "../src/claude/commandRegistry.ts"
import type { McpToolCallResult } from "../src/claude/contract.ts"
import { startClaudeServer } from "../src/claude/lifecycle.ts"
import type { FramedLine } from "../src/claude/mcpMessages.ts"
import { serveMcp } from "../src/claude/mcpServe.ts"
import { createMainSessionFacts, UNAUTHORIZED_MESSAGE } from "../src/claude/roleRegistry.ts"
import { IDLE_STATUS_LINE } from "../src/claude/statusLine.ts"
import { routeCall } from "../src/claude/toolRouter.ts"
import { PLAN_COMMAND_NAME, STOP_COMMAND_NAME } from "../src/commandText.ts"
import {
  coreHost,
  engineConfig,
  fakeQueue,
  projectDirectory,
  textOf,
  WAIT_LABEL,
} from "./claudeLifecycleFixtures.ts"
import {
  BRIDGE_TEST_INSTANCE,
  BRIDGE_TEST_TOKEN,
  initializeRequest,
  signal,
} from "./claudeMcpHarness.ts"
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
    instance: BRIDGE_TEST_INSTANCE,
    queue,
    commands,
    facts: createMainSessionFacts(),
    command: { projectDir: "/unused-by-this-test" },
    readStatus: () => Promise.resolve(IDLE_STATUS_LINE),
  }
  return routeCall(
    context,
    { tools: () => [], sessionId: undefined, signal: signal() },
    { name, args, cancel: signal() },
  )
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

test("host_hello answers the engine instance without a token and never reads the queue", async () => {
  const { queue, calls } = fakeQueue()
  const result = await bridgeCall(queue, BRIDGE_HELLO_TOOL, {})
  expect(result.isError).toBe(false)
  expect(textOf(result)).toEqual({ ok: true, instance: BRIDGE_TEST_INSTANCE })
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
    { name: PLAN_COMMAND_NAME, description: "plan", execute: () => Promise.resolve() },
  ])
  const result = await bridgeCall(queue, BRIDGE_STATUS_TOOL, { token: BRIDGE_TEST_TOKEN }, commands)
  expect(result.isError).toBe(false)
  const expected: HostCommandEntry[] = [{ name: PLAN_COMMAND_NAME, description: "plan" }]
  expect(textOf(result)).toMatchObject({ ok: true, queued: 0, closed: false, commands: expected })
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
