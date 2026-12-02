import { beforeEach, expect, test } from "bun:test"
import { PLAN_COMMAND_NAME } from "@makina/core/commandText.ts"
import { registryKey } from "@makina/core/hostRegistry.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import { BRIDGE_COMMAND_TOOL, BRIDGE_FACTS_TOOL } from "../src/bridgeProtocol.ts"
import { commandLabel } from "../src/commandCatalog.ts"
import { FACTS_REGISTRY_NAME, postFacts, REFUSED_CAUSES } from "../src/modFacts.ts"
import { UNAUTHORIZED_MESSAGE } from "../src/roleRegistry.ts"
import { captureMod, commandRunHandler } from "./claudeBridgeHarness.ts"
import {
  answeringHello,
  BRIDGE_TEST_TOKEN,
  POLL_ATTEMPTS,
  POLL_INTERVAL_MS,
  toolResult,
} from "./claudeMcpHarness.ts"
import { deliveryHarness, turnStepHandler } from "./claudeModDeliveryHarness.ts"
import { drainStream, streamPassThrough } from "./claudeModLoopHarness.ts"

// The facts registry is process-wide, and a turn step in any suite leaves its effort in it.
beforeEach(() => {
  delete (globalThis as Record<symbol, unknown>)[registryKey(FACTS_REGISTRY_NAME)]
})

test("posting facts skips an unchanged pair and retries a pair the engine refused", async () => {
  const model = `claude-facts-${crypto.randomUUID()}`
  const h = deliveryHarness({ model: () => Promise.resolve(model) })
  await postFacts(h.$, "medium")
  await postFacts(h.$, "medium")
  expect(h.calls).toHaveLength(1)
  await postFacts(h.$, "low")
  expect(h.calls).toHaveLength(2)
  expect(h.calls[0]).toEqual({
    server: "plugin:makina:makina",
    tool: BRIDGE_FACTS_TOOL,
    args: { model, effort: "medium", token: BRIDGE_TEST_TOKEN },
  })
  const refusal = toolResult({
    ok: false,
    reason: "unauthorized",
    message: UNAUTHORIZED_MESSAGE,
  })
  const refused = deliveryHarness({ model: () => Promise.resolve(`${model}-refused`) })
  refused.$.mcp.call = answeringHello((server, tool, args) => {
    refused.calls.push({ server, tool, args })
    return Promise.resolve(refusal)
  })
  const refusedMessage = `Makina did not record the model and effort: ${REFUSED_CAUSES.unauthorized}`
  await expect(postFacts(refused.$, "high")).rejects.toThrow(refusedMessage)
  await expect(postFacts(refused.$, "high")).rejects.toThrow(refusedMessage)
  expect(refused.calls).toHaveLength(2)
})

test("posting facts tells a restarted engine under a new credential the unchanged pair again", async () => {
  const model = `claude-restart-${crypto.randomUUID()}`
  const restartedToken = "bridge-token-restarted"
  const h = deliveryHarness({ model: () => Promise.resolve(model) })
  await postFacts(h.$, "medium")
  await postFacts(h.$, "medium")
  expect(h.calls).toHaveLength(1)
  h.$.fs.read = () => Promise.resolve(`${restartedToken}\n`)
  await postFacts(h.$, "medium")
  expect(h.calls).toHaveLength(2)
  expect(h.calls[1]?.args).toEqual({ model, effort: "medium", token: restartedToken })
  await postFacts(h.$, "medium")
  expect(h.calls).toHaveLength(2)
})

test("the turn.step hook is an async generator, the only form the host loader accepts for a streaming event", () => {
  expect(turnStepHandler().constructor.name).toBe("AsyncGeneratorFunction")
})

test("a turn step posts the session's model and effort to the engine", async () => {
  const model = `claude-facts-${crypto.randomUUID()}`
  const h = deliveryHarness({ model: () => Promise.resolve(model) })
  const continued = await drainStream(turnStepHandler()(h.$, { effort: "high" }, streamPassThrough))
  expect(continued).toEqual({ effort: "high" })
  expect(
    await pollUntil(() => h.calls.length === 1, {
      attempts: POLL_ATTEMPTS,
      intervalMs: POLL_INTERVAL_MS,
    }),
  ).toBe(true)
  expect(h.calls[0]).toEqual({
    server: "plugin:makina:makina",
    tool: BRIDGE_FACTS_TOOL,
    args: { model, effort: "high", token: BRIDGE_TEST_TOKEN },
  })
})

test("a subagent's turn step continues without posting, so a role's effort never stands for the main session's", async () => {
  const h = deliveryHarness({ model: () => Promise.resolve(`claude-facts-${crypto.randomUUID()}`) })
  const step = turnStepHandler()
  const subagentStep = { effort: "low", agentId: "agent-1" }
  expect(await drainStream(step(h.$, subagentStep, streamPassThrough))).toEqual(subagentStep)
  await drainStream(step(h.$, { effort: "high" }, streamPassThrough))
  expect(
    await pollUntil(() => h.calls.length > 0, {
      attempts: POLL_ATTEMPTS,
      intervalMs: POLL_INTERVAL_MS,
    }),
  ).toBe(true)
  expect(h.calls.map((call) => call.args?.effort)).toEqual(["high"])
})

test("a turn step whose facts cannot be read is shown on the transcript and never stops the turn", async () => {
  const h = deliveryHarness({ model: () => Promise.reject(new Error("model unavailable")) })
  const continued = await drainStream(turnStepHandler()(h.$, { effort: "low" }, streamPassThrough))
  expect(continued).toEqual({ effort: "low" })
  expect(
    await pollUntil(() => h.logs.length === 1, {
      attempts: POLL_ATTEMPTS,
      intervalMs: POLL_INTERVAL_MS,
    }),
  ).toBe(true)
  expect(h.logs).toEqual(["could not update the role model settings: an unexpected error occurred"])
  expect(h.calls).toEqual([])
})

test("a turn-step facts failure is logged once per run of identical failures, again after a success or a changed failure", async () => {
  // The facts registry is process-wide, so this test's failure texts are unique to it. The
  // sentinel "ok" resolves the model; any other entry is the error the model read rejects with.
  const unavailable = `model unavailable ${crypto.randomUUID()}`
  const offline = `model offline ${crypto.randomUUID()}`
  const outcomes = [unavailable, unavailable, unavailable, "ok", unavailable, unavailable, offline]
  const model = `claude-facts-${crypto.randomUUID()}`
  let attempts = 0
  const h = deliveryHarness({
    model: () => {
      const outcome = outcomes[attempts] ?? "ok"
      attempts += 1
      if (outcome === "ok") {
        return Promise.resolve(model)
      }
      return Promise.reject(new Error(outcome))
    },
  })
  const handler = turnStepHandler()
  await forEachSequentially(outcomes, async (_outcome, step) => {
    await drainStream(handler(h.$, { effort: "low" }, streamPassThrough))
    expect(
      await pollUntil(() => attempts === step + 1, {
        attempts: POLL_ATTEMPTS,
        intervalMs: POLL_INTERVAL_MS,
      }),
    ).toBe(true)
    // A macrotask boundary lets the step's post chain settle before the next step reads the state.
    await Bun.sleep(0)
  })
  // Each failure's raw text is deduplicated, but every line names the failure in the same plain words.
  expect(h.logs).toEqual([
    "could not update the role model settings: an unexpected error occurred",
    "could not update the role model settings: an unexpected error occurred",
    "could not update the role model settings: an unexpected error occurred",
  ])
})

/** The engine's answer to the plan start in these tests. */
const PLAN_STARTED = "Planning started."

/** Runs /makina-plan through the mod's command hook on `h`, as Claude Code does, and returns its reply. */
function runPlan(h: ReturnType<typeof deliveryHarness>) {
  return commandRunHandler(captureMod(), PLAN_COMMAND_NAME)(h.$, { args: "add a feature" })
}

/** A harness whose engine starts planning, with the given model and merged settings. */
function planHarness(model: () => Promise<string>, settings: Record<string, unknown>) {
  return deliveryHarness({
    model,
    settings: () => Promise.resolve(settings),
    command: () => ({ ok: true, text: PLAN_STARTED }),
  })
}

test("a start command in a fresh session posts the model with its settings effort first, the model's own entry over the top level", async () => {
  const model = `claude-fresh-${crypto.randomUUID()}`
  const h = planHarness(() => Promise.resolve(model), {
    effortLevel: "high",
    modelSettings: { [model]: { effortLevel: "low" }, "claude-other": { effortLevel: "max" } },
  })
  expect(await runPlan(h)).toEqual({ text: PLAN_STARTED })
  expect(h.calls.map((call) => call.tool)).toEqual([BRIDGE_FACTS_TOOL, BRIDGE_COMMAND_TOOL])
  expect(h.calls[0]?.args).toEqual({ model, effort: "low", token: BRIDGE_TEST_TOKEN })
  const topLevel = `claude-top-${crypto.randomUUID()}`
  const fallback = planHarness(() => Promise.resolve(topLevel), {
    effortLevel: "high",
    modelSettings: { [topLevel]: {}, "claude-other": { effortLevel: "max" } },
  })
  expect(await runPlan(fallback)).toEqual({ text: PLAN_STARTED })
  expect(fallback.calls[0]?.args).toEqual({
    model: topLevel,
    effort: "high",
    token: BRIDGE_TEST_TOKEN,
  })
})

test("a start command posts the latest turn step's effort over the settings", async () => {
  let model = `claude-turn-${crypto.randomUUID()}`
  const switched = `claude-switched-${crypto.randomUUID()}`
  const h = planHarness(() => Promise.resolve(model), {
    effortLevel: "low",
    modelSettings: { [switched]: { effortLevel: "low" } },
  })
  await drainStream(turnStepHandler()(h.$, { effort: "max" }, streamPassThrough))
  expect(
    await pollUntil(() => h.calls.length === 1, {
      attempts: POLL_ATTEMPTS,
      intervalMs: POLL_INTERVAL_MS,
    }),
  ).toBe(true)
  // A model chosen after the turn is posted with that turn's effort, never the settings' one.
  model = switched
  expect(await runPlan(h)).toEqual({ text: PLAN_STARTED })
  expect(h.calls.map((call) => call.tool)).toEqual([
    BRIDGE_FACTS_TOOL,
    BRIDGE_FACTS_TOOL,
    BRIDGE_COMMAND_TOOL,
  ])
  expect(h.calls[1]?.args).toEqual({ model: switched, effort: "max", token: BRIDGE_TEST_TOKEN })
})

test("a start command with no turn step and no settings effort posts nothing, and the engine answers as before", async () => {
  const model = `claude-unset-${crypto.randomUUID()}`
  const h = planHarness(() => Promise.resolve(model), { modelSettings: { [model]: {} } })
  expect(await runPlan(h)).toEqual({ text: PLAN_STARTED })
  expect(h.calls.map((call) => call.tool)).toEqual([BRIDGE_COMMAND_TOOL])
  expect(h.debugLogs).toEqual([])
  expect(h.logs).toEqual([`${commandLabel(PLAN_COMMAND_NAME)} add a feature`])
})

test("a failed facts post before a start command is logged to debug and never stops the command", async () => {
  const model = `claude-down-${crypto.randomUUID()}`
  const h = planHarness(() => Promise.resolve(model), { effortLevel: "medium" })
  const engine = h.$.mcp.call
  h.$.mcp.call = (server, tool, args) => {
    if (tool === BRIDGE_FACTS_TOOL) {
      return Promise.reject(new Error("bridge down"))
    }
    return engine(server, tool, args)
  }
  expect(await runPlan(h)).toEqual({ text: PLAN_STARTED })
  expect(h.requests).toEqual(["add a feature"])
  expect(h.debugLogs).toContain(
    "could not update the role model settings before the command: an unexpected error occurred",
  )
  expect(h.logs).toEqual([`${commandLabel(PLAN_COMMAND_NAME)} add a feature`])
  const unreadable = planHarness(() => Promise.resolve(model), {})
  unreadable.$.settings.read = () => Promise.reject(new Error("settings unreadable"))
  expect(await runPlan(unreadable)).toEqual({ text: PLAN_STARTED })
  expect(unreadable.calls.map((call) => call.tool)).toEqual([BRIDGE_COMMAND_TOOL])
})
