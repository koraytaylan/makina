import { expect, test } from "bun:test"
import type { HostCommandEntry } from "../src/claude/bridgeProtocol.ts"
import { createCommandRegistry } from "../src/claude/commandRegistry.ts"
import type { McpToolCallResult } from "../src/claude/contract.ts"
import {
  BRIDGE_TOOL_DEFINITIONS,
  type McpToolRouter,
  routeCall,
  startClaudeServer,
} from "../src/claude/lifecycle.ts"
import type { MakinaHost } from "../src/plugin.ts"
import {
  BRIDGE_TEST_TOKEN,
  coreHost,
  emptyInput,
  engineConfig,
  fakeQueue,
  liveSignal,
  projectDirectory,
  serveUntilAborted,
  textOf,
  WAIT_LABEL,
} from "./claude-server-lifecycle-fixtures.ts"
import { within } from "./timing.ts"

/** The bridge context routeCall takes, as the lifecycle builds it. */
type BridgeCallContext = Parameters<typeof routeCall>[0]

/** One bridge call through the router with the bridge token; bridge tools never read the core session. */
function bridgeCall(
  queue: ReturnType<typeof fakeQueue>["queue"],
  name: string,
  args: unknown,
  commands = createCommandRegistry(),
): Promise<McpToolCallResult> {
  const context: BridgeCallContext = { token: BRIDGE_TEST_TOKEN, queue, commands }
  return routeCall(
    context,
    { tools: new Map(), sessionId: undefined, signal: liveSignal() },
    name,
    args,
  )
}

/** Starts a lifecycle whose serve loop hands back its router, and runs it until `finish`. */
async function routedLifecycle(host: MakinaHost, sessionId: string | undefined) {
  const { queue } = fakeQueue()
  let captured: McpToolRouter | undefined
  const lifecycle = await within(
    startClaudeServer(engineConfig(projectDirectory(), sessionId), queue, {
      createHost: () => host,
      serve: (input, output, signal, router) => {
        captured = router
        return serveUntilAborted()(input, output, signal, router)
      },
    }),
    WAIT_LABEL,
  )
  const controller = new AbortController()
  const running = lifecycle.run(emptyInput(), () => undefined, controller.signal)
  if (!captured) {
    throw new Error("serve did not receive a router")
  }
  return {
    router: captured,
    finish: async () => {
      controller.abort()
      await within(running, "run after abort")
    },
  }
}

/** A core host that records every tool name the core registers, then installs them as usual. */
function registrationRecorder(registered: string[]): MakinaHost {
  const base = coreHost([])
  return {
    ...base,
    registerTools: (definitions) => {
      registered.push(...definitions.map((definition) => definition.name))
      return base.registerTools(definitions)
    },
  }
}

test("host_status with a missing token is refused and never reads the queue", async () => {
  const { queue, calls } = fakeQueue()
  const result = await bridgeCall(queue, "host_status", {})
  expect(result.isError).toBe(true)
  expect(textOf(result)).toEqual({
    ok: false,
    reason: "unauthorized",
    message: "bridge token missing or wrong",
  })
  expect(calls).toEqual([])
})

test("host_poll with a wrong token is refused and never reaches the queue", async () => {
  const { queue, calls } = fakeQueue()
  const result = await bridgeCall(queue, "host_poll", {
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
  const result = await bridgeCall(queue, "host_reply", {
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
  const result = await bridgeCall(queue, "host_status", { token: BRIDGE_TEST_TOKEN }, commands)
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
  const registered: string[] = []
  const { router, finish } = await routedLifecycle(registrationRecorder(registered), "session-7")
  expect(registered.length).toBeGreaterThan(0)
  expect(router.list().map((definition) => definition.name)).toEqual([
    ...BRIDGE_TOOL_DEFINITIONS.map((definition) => definition.name),
    ...registered,
  ])
  await finish()
})

test("a core tool call without a session id is refused through the router", async () => {
  const registered: string[] = []
  const { router, finish } = await routedLifecycle(registrationRecorder(registered), undefined)
  const [first] = registered
  expect(first).toBeDefined()
  const outcome = await within(router.call(first ?? "", {}), "refused core call")
  expect(outcome).toEqual({
    content: [{ type: "text", text: "refused: no Claude Code session id for this tool call" }],
    isError: true,
  })
  await finish()
})

test("an unknown tool name is refused as an isError result, never thrown", async () => {
  const { router, finish } = await routedLifecycle(coreHost([]), "session-9")
  const outcome = await within(router.call("makina_nope", {}), "unknown tool")
  expect(outcome).toEqual({
    content: [{ type: "text", text: "unknown tool makina_nope" }],
    isError: true,
  })
  await finish()
})

test("host_poll with an out-of-range wait is refused by the parser, not clamped", async () => {
  const { queue, calls } = fakeQueue()
  const result = await bridgeCall(queue, "host_poll", {
    waitMs: Number.MAX_SAFE_INTEGER,
    loopId: "loop-1",
    token: BRIDGE_TEST_TOKEN,
  })
  expect(result.isError).toBe(true)
  expect(textOf(result)).toMatchObject({ ok: false, reason: "invalid-arguments" })
  expect(calls).toEqual([])
})
