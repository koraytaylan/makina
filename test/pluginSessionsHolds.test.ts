import { afterEach, expect, test } from "bun:test"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import {
  CLEARED_TOOL_OUTPUT,
  CONTEXT_CLEAR_TRIGGER_BYTES,
  KEPT_RECENT_TOOL_OUTPUTS,
} from "../src/contextBudget.ts"
import { errorMessage } from "../src/errorMessage.ts"
import { SESSION_ID_FIELD } from "../src/externalKeys.ts"
import { ANCHOR_FRAME } from "../src/opencode/locationAnchor.ts"
import { pluginSessions } from "../src/opencode/pluginSessions.ts"
import { pluginSessionsFixture, roleCheckout } from "./pluginSessionsFixture.ts"
import { within } from "./timing.ts"

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((close) => close()))
})

const committedCheckout = () => roleCheckout(cleanups)
const fixture = () => pluginSessionsFixture(cleanups)

type ContextCallback = (event: unknown) => Promise<void> | undefined

/** An adapter over a host whose `context` hook callbacks the test invokes as the host's step would. */
async function holdingAdapter() {
  const contexts: ContextCallback[] = []
  const context = {
    session: {
      hook: (name: string, callback: ContextCallback) => {
        if (name === "context") {
          contexts.push(callback)
        }
        return Promise.resolve({ dispose: () => Promise.resolve() })
      },
    },
    shell: { hook: () => Promise.resolve({ dispose: () => Promise.resolve() }) },
    tool: {
      transform: () => Promise.resolve({ dispose: () => Promise.resolve() }),
      hook: () => Promise.resolve({ dispose: () => Promise.resolve() }),
    },
  } as unknown as PluginContext
  const adapter = await pluginSessions(context)
  const step = (sessionId: string, messages: unknown[] = []) =>
    contexts.map((callback) => callback({ [SESSION_ID_FIELD]: sessionId, messages }))
  return { adapter, step }
}

const SETTLE_MS = 20
const SHELL_TIMEOUT_MS = 5000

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
