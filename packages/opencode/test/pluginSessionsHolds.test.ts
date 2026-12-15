import { afterEach, expect, test } from "bun:test"
import {
  CLEARED_TOOL_OUTPUT,
  CONTEXT_CLEAR_TRIGGER_BYTES,
  KEPT_RECENT_TOOL_OUTPUTS,
} from "@makina/core/contextBudget.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { MESSAGE_ID_KEY, SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { within } from "@makina/core/test/timing.ts"
import { ANCHOR_FRAME } from "../src/locationAnchor.ts"
import {
  type ContextCallback,
  holdingAdapter,
  pluginSessionsFixture,
  roleCheckout,
} from "./pluginSessionsFixture.ts"

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((close) => close()))
})

const committedCheckout = () => roleCheckout(cleanups)
const fixture = () => pluginSessionsFixture(cleanups)

const SETTLE_MS = 20
const UNLIMITED_ROLE_STEPS = 150
const SHELL_TIMEOUT_MS = 5000
const IDLE_ACTIVITY_PATTERN = /^\d+:idle$/u
const BUSY_ACTIVITY_PATTERN = /^\d+:busy$/u

/** Tool outputs in a request that the context bound must trim. */
function oversizedRequest(): Array<{ content: unknown[] }> {
  const count = KEPT_RECENT_TOOL_OUTPUTS * 2
  const bytes = Math.ceil(CONTEXT_CLEAR_TRIGGER_BYTES / KEPT_RECENT_TOOL_OUTPUTS)
  return Array.from({ length: count }, (_, index) => ({
    content: [
      {
        type: "tool-result",
        id: `call-${index}`,
        result: { type: "text", value: "x".repeat(bytes) },
      },
    ],
  }))
}

test("a factory role's requests clear old tool outputs, while other sessions' requests are untouched", async () => {
  const { adapter, step } = await holdingAdapter()
  cleanups.push(adapter.dispose)
  await adapter.api.environment?.({
    [SESSION_ID_FIELD]: "role",
    variables: {},
    checkout: await committedCheckout(),
  })
  const role = oversizedRequest()
  const other = oversizedRequest()
  const untouched = JSON.stringify(other)
  step("role", role)
  step("unrelated", other)
  expect(JSON.stringify(role)).toContain(CLEARED_TOOL_OUTPUT)
  expect(JSON.stringify(other)).toBe(untouched)
})

test("a role turn past its step limit fails before that model request, and its next prompt renews the limit", async () => {
  const prompts: ContextCallback[] = []
  const { adapter, step } = await holdingAdapter((name, callback) => {
    if (name === "prompt") {
      prompts.push(callback)
    }
  })
  cleanups.push(adapter.dispose)
  await adapter.api.environment?.({
    [SESSION_ID_FIELD]: "developer",
    variables: {},
    checkout: await committedCheckout(),
    stepLimit: 2,
  })
  step("developer")
  step("developer")
  const exceeded = "role turn spent its 2 model steps without reporting"
  expect(() => step("developer")).toThrow(exceeded)
  expect(() => step("developer")).toThrow(exceeded)
  for (const prompt of prompts) {
    prompt({ [SESSION_ID_FIELD]: "developer", [MESSAGE_ID_KEY]: "next" })
  }
  expect(step("developer")).toEqual([undefined])
})

test("a role with no step limit keeps stepping", async () => {
  const { adapter, step } = await holdingAdapter()
  cleanups.push(adapter.dispose)
  await adapter.api.environment?.({
    [SESSION_ID_FIELD]: "architect",
    variables: {},
    checkout: await committedCheckout(),
  })
  for (let spent = 0; spent < UNLIMITED_ROLE_STEPS; spent += 1) {
    expect(step("architect")).toEqual([undefined])
  }
})

test("a held session step stays executing until released, and the release fails it before any model request", async () => {
  const { adapter, step } = await holdingAdapter()
  cleanups.push(adapter.dispose)
  const hold = adapter.api.holdExecution?.({ [SESSION_ID_FIELD]: "anchor" })
  if (!hold) {
    throw new Error("the adapter offers no execution hold")
  }
  const [held] = step("anchor")
  await within(hold.engaged, "the hold to engage")
  let settled = false
  const outcome = Promise.resolve(held).then(
    () => "resolved",
    (error: unknown) => errorMessage(error),
  )
  outcome.finally(() => {
    settled = true
  })
  await Bun.sleep(SETTLE_MS)
  expect(settled).toBe(false)
  hold.release()
  expect(await outcome).toBe("makina released this location anchor")
  // A released hold is forgotten: the next step of that session runs unheld.
  expect(step("anchor")).toEqual([undefined])
})

test("steps of sessions without a hold pass through the context hook untouched", async () => {
  const { adapter, step } = await holdingAdapter()
  cleanups.push(adapter.dispose)
  expect(step("role", [{ role: "user", content: [{ type: "text", text: "work" }] }])).toEqual([
    undefined,
  ])
})

test("an anchor turn no live hold claims, such as one the host resumed after a restart, fails before any model request", async () => {
  const { adapter, step } = await holdingAdapter()
  cleanups.push(adapter.dispose)
  const resumed = [{ role: "user", content: [{ type: "text", text: `${ANCHOR_FRAME}\nrun` }] }]
  expect(() => step("anchor", resumed)).toThrow(
    "refused: this location anchor's background run is no longer active",
  )
})

test("disposing an adapter releases only its own holds", async () => {
  const owned = await holdingAdapter()
  const other = await holdingAdapter()
  cleanups.push(other.adapter.dispose)
  const ownedHold = owned.adapter.api.holdExecution?.({ [SESSION_ID_FIELD]: "owned-anchor" })
  const otherHold = other.adapter.api.holdExecution?.({ [SESSION_ID_FIELD]: "other-anchor" })
  if (!(ownedHold && otherHold)) {
    throw new Error("the adapter offers no execution hold")
  }
  const ownedStep = Promise.resolve(owned.step("owned-anchor")[0]).then(
    () => "resolved",
    (error: unknown) => errorMessage(error),
  )
  let otherSettled = false
  Promise.resolve(other.step("other-anchor")[0])
    .catch(() => undefined)
    .finally(() => {
      otherSettled = true
    })
  await owned.adapter.dispose()
  expect(await ownedStep).toBe("makina released this location anchor")
  await Bun.sleep(SETTLE_MS)
  expect(otherSettled).toBe(false)
  otherHold.release()
})

test("a role's background shell request runs in the foreground so interrupting the role stops it", async () => {
  const h = await fixture()
  const id = await h.spawn()
  await h.hooks.shell(id, "true", undefined, { background: true })
  await h.hooks.shell(id, "true", undefined, { background: true, timeout: SHELL_TIMEOUT_MS })
  await h.hooks.shell("user-chat", "true", undefined, { background: true })
  expect(h.hooks.environments.map((shell) => shell.input)).toEqual([
    { command: "true", workdir: undefined, background: false, timeout: 0 },
    { command: "true", workdir: undefined, background: false, timeout: SHELL_TIMEOUT_MS },
    { command: "true", workdir: undefined, background: true },
  ])
})

test("api.activity reflects busy tool execution, advances after tool and step hooks, and returns undefined for unbound sessions", async () => {
  const h = await fixture()
  const id = await h.spawn()
  expect(await h.isolated.api.activity?.({ [SESSION_ID_FIELD]: "unrelated" })).toBeUndefined()
  const initial = await h.isolated.api.activity?.({ [SESSION_ID_FIELD]: id })
  expect(initial).toMatch(IDLE_ACTIVITY_PATTERN)
  let during: string | number | undefined
  const hook = await h.hooks.context.shell.hook("create.before", async () => {
    during = await h.isolated.api.activity?.({ [SESSION_ID_FIELD]: id })
  })
  try {
    await Bun.sleep(2)
    await h.hooks.shell(id, "true")
  } finally {
    await hook.dispose()
  }
  expect(during).toMatch(BUSY_ACTIVITY_PATTERN)
  const afterTool = await h.isolated.api.activity?.({ [SESSION_ID_FIELD]: id })
  expect(afterTool).toMatch(IDLE_ACTIVITY_PATTERN)
  expect(afterTool).not.toBe(initial)

  const { adapter, step } = await holdingAdapter()
  cleanups.push(adapter.dispose)
  await adapter.api.environment?.({
    [SESSION_ID_FIELD]: "stepped-role",
    variables: {},
    checkout: await committedCheckout(),
  })
  const beforeStep = await adapter.api.activity?.({ [SESSION_ID_FIELD]: "stepped-role" })
  await Bun.sleep(2)
  await Promise.all(step("stepped-role"))
  const afterStep = await adapter.api.activity?.({ [SESSION_ID_FIELD]: "stepped-role" })
  expect(afterStep).toMatch(IDLE_ACTIVITY_PATTERN)
  expect(afterStep).not.toBe(beforeStep)
})
