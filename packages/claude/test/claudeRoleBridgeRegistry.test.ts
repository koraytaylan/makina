import { afterEach, expect, test } from "bun:test"
import { asRefusal } from "@makina/core/errorMessage.ts"
import { within } from "@makina/core/test/timing.ts"
import { BRIDGE_CALL_NAMES, BRIDGE_HELLO_TOOL } from "../src/bridgeProtocol.ts"
import { createRoleBridge, ROLE_HTTP_STATUS } from "../src/roleBridge.ts"
import {
  CONTEXT_WINDOW_SUFFIX,
  ROLE_SESSION_ID_REFUSAL,
  type RoleBridge,
  type RoleToolInvoker,
} from "../src/roleContract.ts"
import {
  createMainSessionFacts,
  FACTS_INVALID_MESSAGE,
  MAX_FACT_LENGTH,
} from "../src/roleRegistry.ts"
import { AWAIT_MS } from "./claudeBridgeQueueHarness.ts"
import { BRIDGE_TEST_TOKEN } from "./claudeMcpHarness.ts"
import {
  advertisedNames,
  closeBridges,
  DEFINITIONS,
  openBridge,
  recordingRoleInvoker,
  rpc,
} from "./claudeRoleBridgeHarness.ts"

afterEach(closeBridges)

/** A fresh session id and tool list for one registration, with an invoker that records nothing. */
function registration(tools: string[] = ["task"]) {
  return { sessionId: crypto.randomUUID(), tools, invoke: recordingRoleInvoker([]) }
}

/** The message an attempt throws, or undefined when it returns without throwing. */
function thrownMessage(attempt: () => unknown): string | undefined {
  try {
    attempt()
    return undefined
  } catch (error) {
    if (error instanceof Error) {
      return error.message
    }
    return String(error)
  }
}

test("a registration whose session or invoker is at fault is refused, and stores nothing", () => {
  const bridge = openBridge()
  const live = registration()
  bridge.register(live)
  const invoke = recordingRoleInvoker([])
  const cases: [string, () => unknown][] = [
    [
      `role session ${live.sessionId} is already registered`,
      () => bridge.register({ ...live, tools: ["task"] }),
    ],
    [
      asRefusal(ROLE_SESSION_ID_REFUSAL),
      () => bridge.register({ sessionId: "not-a-uuid", tools: ["task"], invoke }),
    ],
    [
      asRefusal(ROLE_SESSION_ID_REFUSAL),
      () =>
        bridge.register({ sessionId: crypto.randomUUID().toUpperCase(), tools: ["task"], invoke }),
    ],
    [
      "has no tool invoker",
      () =>
        bridge.register({
          sessionId: crypto.randomUUID(),
          tools: ["task"],
          invoke: "not a function" as unknown as RoleToolInvoker,
        }),
    ],
  ]
  for (const [message, attempt] of cases) {
    expect(thrownMessage(attempt)).toContain(message)
  }
})

test("a registration whose tools are at fault is refused, and stores nothing", () => {
  const bridge = openBridge()
  const invoke = recordingRoleInvoker([])
  const offered = (tools: string[]) => () =>
    bridge.register({ sessionId: crypto.randomUUID(), tools, invoke })
  const cases: [string, () => unknown][] = [
    [`bridge tool ${BRIDGE_HELLO_TOOL} cannot be offered to a role`, offered([BRIDGE_HELLO_TOOL])],
    ["role tool task is already registered", offered(["task", "task"])],
    ["refused: role tool nowhere is not an installed tool", offered(["nowhere"])],
  ]
  for (const [message, attempt] of cases) {
    expect(thrownMessage(attempt)).toBe(message)
  }
})

test("a refused registration stores no session, so the same id registers afterwards", () => {
  const bridge = openBridge()
  const sessionId = crypto.randomUUID()
  const invoke = recordingRoleInvoker([])
  expect(() => bridge.register({ sessionId, tools: ["nowhere"], invoke })).toThrow(
    "is not an installed tool",
  )
  expect(() => bridge.register({ sessionId, tools: ["status"], invoke })).not.toThrow()
})

test("a registration advertises the installed definitions of its tools only", async () => {
  const bridge = openBridge()
  const reg = registration()
  const role = { sessionId: reg.sessionId, ...bridge.register(reg) }
  expect(await advertisedNames(bridge, role)).toEqual(["task"])
})

test("unregister removes the role's token, and an unknown session id is a no-op", async () => {
  const bridge = openBridge()
  const reg = registration()
  const role = { sessionId: reg.sessionId, ...bridge.register(reg) }
  bridge.unregister(crypto.randomUUID())
  expect(await advertisedNames(bridge, role)).toEqual(["task"])
  bridge.unregister(role.sessionId)
  const response = await within(
    rpc(bridge, role, { id: 9, method: "tools/list" }),
    "after unregister",
    AWAIT_MS,
  )
  expect(response.status).toBe(ROLE_HTTP_STATUS.unauthorized)
})

test("a closed bridge refuses every connection", async () => {
  const bridge: RoleBridge = createRoleBridge(() => DEFINITIONS)
  const reg = registration()
  const role = { sessionId: reg.sessionId, ...bridge.register(reg) }
  await bridge.close()
  await expect(
    within(rpc(bridge, role, { id: 1, method: "tools/list" }), "closed bridge", AWAIT_MS),
  ).rejects.toThrow()
})

const FACTS_MODEL = `claude-opus-5-5${CONTEXT_WINDOW_SUFFIX}`

/** The body of a host_facts call for the facts tests, with overrides for the field under test. */
function factsBody(overrides: Record<string, unknown> = {}) {
  return { model: FACTS_MODEL, effort: "high", ...overrides }
}

test("the facts invalid-arguments refusal names the two exact fields and no bridge tool or call", () => {
  expect(FACTS_INVALID_MESSAGE).toBe(
    `facts request must be exactly model and effort, each text of 1 to ${MAX_FACT_LENGTH} characters`,
  )
  const names = [BRIDGE_HELLO_TOOL, ...BRIDGE_CALL_NAMES]
  expect(names.filter((name) => FACTS_INVALID_MESSAGE.includes(name))).toEqual([])
})

test("a host_facts body that is not exactly the two bounded facts is invalid, and the store keeps its facts", () => {
  const store = createMainSessionFacts()
  store.record(factsBody())
  const refusal = {
    ok: false as const,
    reason: "invalid-arguments" as const,
    message: FACTS_INVALID_MESSAGE,
  }
  const refused = [
    factsBody({ extra: 1 }),
    factsBody({ token: BRIDGE_TEST_TOKEN }),
    { model: "opus" },
    factsBody({ model: "" }),
    factsBody({ effort: 7 }),
    factsBody({ effort: "e".repeat(MAX_FACT_LENGTH + 1) }),
    null,
    "facts",
    [FACTS_MODEL, "high"],
  ]
  for (const body of refused) {
    expect(store.record(body)).toEqual(refusal)
  }
  expect(store.current()).toEqual({ model: FACTS_MODEL, effort: "high" })
})

test("an accepted host_facts call reports whether the facts changed, and current returns a copy", () => {
  const store = createMainSessionFacts()
  expect(store.record(factsBody())).toEqual({ ok: true, changed: true })
  expect(store.record(factsBody())).toEqual({ ok: true, changed: false })
  expect(store.record(factsBody({ effort: "max" }))).toEqual({ ok: true, changed: true })
  const copy: { model?: string; effort?: string } = store.current()
  copy.effort = "tampered"
  expect(store.current()).toEqual({ model: FACTS_MODEL, effort: "max" })
})
