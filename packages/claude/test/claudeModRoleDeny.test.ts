import { beforeEach, expect, test } from "bun:test"
import { SHELL_ID_KEY, TASK_ID_KEY } from "@makina/core/externalKeys.ts"
import { noop } from "@makina/core/noop.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import { BRIDGE_HELLO_TOOL } from "../src/bridgeProtocol.ts"
import {
  aimsAtRoleAgent,
  applyRoleRequest,
  ROLE_CHECK_FAILED_MESSAGE,
  ROLE_DENY_MESSAGE,
} from "../src/modRoles.ts"
import { BRIDGE_DENY_MESSAGE, pluginMcpToolName } from "../src/modSupport.ts"
import type { ModOn } from "../src/modTypes.js"
import { register } from "../src/register.ts"
import { deliveryHarness, LIVE_SIGNAL } from "./claudeModDeliveryHarness.ts"
import { AGENT, clearRoleMemory, roleHarness, spawnRequest, WAIT } from "./claudeModRolesHarness.ts"

const NAMED_ROLE = "role-name"

type Hook = (...args: unknown[]) => Promise<unknown>

beforeEach(clearRoleMemory)

/** The tool.call hook the mod registers and its `.catch` handler. */
function toolCallHook() {
  const hooks = new Map<string, Hook>()
  const handlers = new Map<string, Hook>()
  const on = (event: string, second: unknown, third?: unknown) => {
    if (typeof second === "function") {
      hooks.set(event, second as Hook)
    } else {
      hooks.set(`${event}:filtered`, third as Hook)
    }
    return {
      catch: (handler: Hook) => {
        handlers.set(event, handler)
      },
    }
  }
  register(on as unknown as ModOn)
  return { hook: hooks.get("tool.call"), handler: handlers.get("tool.call"), hooks }
}

/** A `next` carrying the call's origin, recording that the call went on. */
function originNext(plugin: string | undefined) {
  const seen: unknown[] = []
  const next = (event: unknown) => {
    seen.push(event)
    return Promise.resolve({ result: "ran" })
  }
  return { seen, next: Object.assign(next, { origin: { plugin } }) }
}

/** A harness with one running role, named so a message can address it. */
async function runningRole() {
  const harness = roleHarness()
  await applyRoleRequest(harness.$, spawnRequest(), LIVE_SIGNAL)
  const [agent] = harness.host.agents
  if (agent !== undefined) {
    agent.name = NAMED_ROLE
  }
  return harness
}

test("a model's stop or message at a role is recognised by id or by name, and any other target is not", async () => {
  const { host, $ } = await runningRole()
  const base = { description: "", prompt: "", messages: [] }
  host.agents.push({ ...base, id: "explore", type: "Explore", status: "running" })
  const aimed = [
    { tool: "TaskStop", [TASK_ID_KEY]: AGENT },
    { tool: "TaskStop", [SHELL_ID_KEY]: AGENT },
    { tool: "TaskStop", [TASK_ID_KEY]: NAMED_ROLE },
    { tool: "SendMessage", to: AGENT },
    { tool: "SendMessage", to: `${NAMED_ROLE} [ref1]` },
  ]
  const clear = [
    { tool: "TaskStop", [TASK_ID_KEY]: "explore" },
    { tool: "SendMessage", to: "main" },
    { tool: "Bash" },
  ]
  expect(await Promise.all(aimed.map((e) => aimsAtRoleAgent($, e)))).toEqual(aimed.map(() => true))
  expect(await Promise.all(clear.map((e) => aimsAtRoleAgent($, e)))).toEqual(clear.map(() => false))
})

test("the model's stop of a role is refused, and it never reaches the host", async () => {
  const { $ } = await runningRole()
  const { seen, next } = originNext("engine")
  const answer = await toolCallHook().hook?.($, { tool: "TaskStop", [TASK_ID_KEY]: AGENT }, next)
  expect(answer).toEqual({ deny: ROLE_DENY_MESSAGE })
  expect(seen).toEqual([])
})

test("the mod's own stop of a role goes on", async () => {
  const { $ } = await runningRole()
  const { seen, next } = originNext("makina")
  await toolCallHook().hook?.($, { tool: "TaskStop", [TASK_ID_KEY]: AGENT }, next)
  expect(seen.length).toBe(1)
})

test("a call aimed elsewhere goes on, and a model's call of the bridge tool is refused as before", async () => {
  const { $ } = await runningRole()
  const { hook } = toolCallHook()
  const { seen, next } = originNext("engine")
  await hook?.($, { tool: "Read" }, next)
  expect(seen.length).toBe(1)
  const tool = pluginMcpToolName("makina", BRIDGE_HELLO_TOOL)
  expect(await hook?.($, { tool }, originNext(undefined).next)).toEqual({
    deny: BRIDGE_DENY_MESSAGE,
  })
})

test("a check that fails refuses the call, and one that fails after it went on keeps its answer", async () => {
  const { handler } = toolCallHook()
  const denied = await handler?.(undefined, {}, Object.assign(noop, { called: false }))
  expect(denied).toEqual({ deny: ROLE_CHECK_FAILED_MESSAGE })
  const ran = Object.assign(() => Promise.resolve({ result: "ran" }), { called: true })
  expect(await handler?.(undefined, {}, ran)).toEqual({ result: "ran" })
})

test("/clear and a resume end no process: the attachment to the engine stays, since the host raises no new start after them, and any other end leaves it", async () => {
  const { hooks } = toolCallHook()
  const { $, engine } = deliveryHarness()
  const ended: unknown[] = []
  const next = (event: unknown) => {
    ended.push(event)
    return Promise.resolve(undefined)
  }
  await hooks.get("session.start")?.($, { cwd: "/checkout", isInteractive: true }, noop)
  expect(await pollUntil(() => engine.attaches.length === 1, WAIT)).toBe(true)
  const e = { reason: "clear" }
  await hooks.get("session.end")?.($, e, next)
  expect(ended).toEqual([e])
  expect(engine.attaches[0]?.left()).toBe(false)
  // A resume ends the starter session the same way: the process, its engine and its attach go on under the resumed one.
  await hooks.get("session.end")?.($, { reason: "resume" }, next)
  expect(engine.attaches[0]?.left()).toBe(false)
  await hooks.get("session.end")?.($, { reason: "exit" }, next)
  expect(engine.attaches[0]?.left()).toBe(true)
})
