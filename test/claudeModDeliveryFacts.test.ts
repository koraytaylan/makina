import { expect, test } from "bun:test"
import { BRIDGE_FACTS_TOOL } from "../src/claude/bridgeProtocol.ts"
import { postFacts } from "../src/claude/modFacts.ts"
import { REFUSED_CAUSES } from "../src/claude/modLoopDelivery.ts"
import { UNAUTHORIZED_MESSAGE } from "../src/claude/roleRegistry.ts"
import { PRODUCT_NAME } from "../src/commandText.ts"
import { forEachSequentially } from "../src/sequential.ts"
import {
  BRIDGE_TEST_TOKEN,
  POLL_ATTEMPTS,
  POLL_INTERVAL_MS,
  toolResult,
} from "./claudeMcpHarness.ts"
import { deliveryHarness, turnStepHandler } from "./claudeModDeliveryHarness.ts"
import { drainStream, streamPassThrough } from "./claudeModLoopHarness.ts"
import { pollUntil } from "./timing.ts"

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
  refused.$.mcp.call = (server, tool, args) => {
    refused.calls.push({ server, tool, args })
    return Promise.resolve(refusal)
  }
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
  expect(h.logs).toEqual([
    `${PRODUCT_NAME}: could not update the role model settings: an unexpected error occurred`,
  ])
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
    `${PRODUCT_NAME}: could not update the role model settings: an unexpected error occurred`,
    `${PRODUCT_NAME}: could not update the role model settings: an unexpected error occurred`,
    `${PRODUCT_NAME}: could not update the role model settings: an unexpected error occurred`,
  ])
})
