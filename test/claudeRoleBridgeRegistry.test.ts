import { afterEach, expect, test } from "bun:test"
import {
  BRIDGE_FACTS_TOOL,
  BRIDGE_POLL_TOOL,
  BRIDGE_TOOL_NAMES,
} from "../src/claude/bridgeProtocol.ts"
import { createRoleBridge, ROLE_HTTP_STATUS } from "../src/claude/roleBridge.ts"
import {
  CONTEXT_WINDOW_SUFFIX,
  ROLE_SESSION_ID_REFUSAL,
  type RoleBridge,
  type RoleToolInvoker,
} from "../src/claude/roleContract.ts"
import {
  createMainSessionFacts,
  FACTS_INVALID_MESSAGE,
  MAX_FACT_LENGTH,
  UNAUTHORIZED_MESSAGE,
} from "../src/claude/roleRegistry.ts"
import { asRefusal } from "../src/errorMessage.ts"
import { AWAIT_MS } from "./claudeBridgeQueueHarness.ts"
import {
  advertisedNames,
  closeBridges,
  DEFINITIONS,
  openBridge,
  recordingRoleInvoker,
  rpc,
} from "./claudeRoleBridgeHarness.ts"
import { within } from "./timing.ts"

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
    [`bridge tool ${BRIDGE_POLL_TOOL} cannot be offered to a role`, offered([BRIDGE_POLL_TOOL])],
    [`bridge tool ${BRIDGE_FACTS_TOOL} cannot be offered to a role`, offered([BRIDGE_FACTS_TOOL])],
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

/** Arguments of a host_facts call for the facts tests, with overrides for the field under test. */
function factsArgs(token: string, overrides: Record<string, unknown> = {}) {
  return { model: `claude-opus-5-5${CONTEXT_WINDOW_SUFFIX}`, effort: "high", token, ...overrides }
}

const FACTS_TOKEN = "facts-token-value"
const FACTS_MODEL = `claude-opus-5-5${CONTEXT_WINDOW_SUFFIX}`

test("a host_facts call without the bridge token is unauthorized, and the store keeps its facts", () => {
  const store = createMainSessionFacts()
  expect(store.record(factsArgs(FACTS_TOKEN), FACTS_TOKEN)).toEqual({ ok: true, changed: true })
  const refusal = {
    ok: false as const,
    reason: "unauthorized" as const,
    message: UNAUTHORIZED_MESSAGE,
  }
  expect(store.record(factsArgs("other", { effort: "low" }), FACTS_TOKEN)).toEqual(refusal)
  expect(store.record({ model: "opus", effort: "low" }, FACTS_TOKEN)).toEqual(refusal)
  for (const given of [null, "facts", ["token"]]) {
    expect(store.record(given, FACTS_TOKEN)).toEqual(refusal)
  }
  expect(store.current()).toEqual({ model: FACTS_MODEL, effort: "high" })
})

test("the facts invalid-arguments refusal names the three exact fields and no internal bridge tool", () => {
  expect(FACTS_INVALID_MESSAGE).toBe(
    `facts request must be exactly model, effort and token, with model and effort text of 1 to ${MAX_FACT_LENGTH} characters`,
  )
  expect(BRIDGE_TOOL_NAMES.filter((name) => FACTS_INVALID_MESSAGE.includes(name))).toEqual([])
})

test("host_facts arguments that are not exactly the two bounded facts are invalid, and the store keeps its facts", () => {
  const store = createMainSessionFacts()
  store.record(factsArgs(FACTS_TOKEN), FACTS_TOKEN)
  const refusal = {
    ok: false as const,
    reason: "invalid-arguments" as const,
    message: FACTS_INVALID_MESSAGE,
  }
  const refused = [
    factsArgs(FACTS_TOKEN, { extra: 1 }),
    { model: "opus", token: FACTS_TOKEN },
    factsArgs(FACTS_TOKEN, { model: "" }),
    factsArgs(FACTS_TOKEN, { effort: 7 }),
    factsArgs(FACTS_TOKEN, { effort: "e".repeat(MAX_FACT_LENGTH + 1) }),
  ]
  for (const args of refused) {
    expect(store.record(args, FACTS_TOKEN)).toEqual(refusal)
  }
  expect(store.current()).toEqual({ model: FACTS_MODEL, effort: "high" })
})

test("an accepted host_facts call reports whether the facts changed, and current returns a copy", () => {
  const store = createMainSessionFacts()
  expect(store.record(factsArgs(FACTS_TOKEN), FACTS_TOKEN)).toEqual({ ok: true, changed: true })
  expect(store.record(factsArgs(FACTS_TOKEN), FACTS_TOKEN)).toEqual({ ok: true, changed: false })
  expect(store.record(factsArgs(FACTS_TOKEN, { effort: "max" }), FACTS_TOKEN)).toEqual({
    ok: true,
    changed: true,
  })
  const copy: { model?: string; effort?: string } = store.current()
  copy.effort = "tampered"
  expect(store.current()).toEqual({ model: FACTS_MODEL, effort: "max" })
})
