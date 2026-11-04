import { expect, test } from "bun:test"
import { BAND_REQUEST_ARGUMENT } from "../src/claude/bandModel.ts"
import { isWithinPayloadBound } from "../src/claude/bridgeGuards.ts"
import {
  BRIDGE_COMMAND_TOOL,
  BRIDGE_FACTS_TOOL,
  BRIDGE_STATUS_TOOL,
  type BridgeJson,
  type HostRequest,
  MAX_PAYLOAD_BYTES,
} from "../src/claude/bridgeProtocol.ts"
import { applyRequest, MAX_DROP_REASON_CHARACTERS, MOD_HANDLER } from "../src/claude/modBridge.ts"
import { postFacts } from "../src/claude/modFacts.ts"
import { REFUSED_CAUSES } from "../src/claude/modLoopDelivery.ts"
import { refreshStatus } from "../src/claude/modStatus.ts"
import { MAX_TRANSCRIPT_LINE_CHARACTERS } from "../src/claude/modSupport.ts"
import type { ModHookContext, ModSubmitResult } from "../src/claude/modTypes.js"
import { register } from "../src/claude/register.ts"
import { UNAUTHORIZED_MESSAGE } from "../src/claude/roleRegistry.ts"
import { PRODUCT_NAME } from "../src/commandText.ts"
import { excerpt } from "../src/excerpt.ts"
import { forEachSequentially } from "../src/sequential.ts"
import {
  BRIDGE_TEST_TOKEN,
  CLOSED,
  EFFECT,
  type Json,
  NOTICE,
  POLL_ATTEMPTS,
  POLL_INTERVAL_MS,
  pollResult,
  toolResult,
} from "./claudeMcpHarness.ts"
import { drainStream, run, scriptedPorts, streamPassThrough } from "./claudeModLoopHarness.ts"
import { pollUntil } from "./timing.ts"

/** The turn.step handler the mod registers, as the test calls it. */
type TurnStepHandler = (
  $: ModHookContext,
  event: { readonly effort: string },
  next: (event: { readonly effort: string }) => AsyncGenerator<unknown, unknown, undefined>,
) => AsyncGenerator<unknown, unknown, undefined>

/** The status line host_status answers with in these tests, which a status tick must pin. */
const STATUS_LINE = `${PRODUCT_NAME}: 1 plan, idle`

/** A signal that stays live for the whole test, as the loop passes its session signal to applyRequest. */
const LIVE_SIGNAL = new AbortController().signal

/** Recording services for applyRequest and the facts post; each surface's calls are kept apart. */
function deliveryHarness(
  options: { readonly submitted?: ModSubmitResult; readonly model?: () => Promise<string> } = {},
) {
  const logs: string[] = []
  const toasts: string[] = []
  const prompts: string[] = []
  const requests: string[] = []
  const statuses: (string | undefined)[] = []
  let invalidations = 0
  const calls: { readonly server: string; readonly tool: string; readonly args: Json }[] = []
  const $ = {
    plugin: { name: "makina", root: "/plugin/root" },
    env: { get: () => Promise.resolve(undefined) },
    clock: {
      after: () => ({ cancel: () => undefined }),
      every: () => ({ cancel: () => undefined }),
    },
    mcp: {
      call: (server: string, tool: string, args: Json) => {
        calls.push({ server, tool, args })
        if (tool === BRIDGE_COMMAND_TOOL) {
          requests.push(String(args.args))
        }
        if (tool === BRIDGE_STATUS_TOOL) {
          return Promise.resolve(toolResult({ ok: true, statusLine: STATUS_LINE }))
        }
        return Promise.resolve(toolResult({ ok: true, changed: true }))
      },
    },
    ui: {
      log: (text: string) => {
        logs.push(text)
      },
      ask: () => Promise.reject(new Error("no dialog answered in this test")),
      toast: (text: string) => {
        toasts.push(text)
      },
      status: (text: string | undefined) => {
        statuses.push(text)
      },
      open: () => Promise.resolve({ isPlaced: false }),
      panes: () => Promise.resolve([]),
      invalidate: () => {
        invalidations += 1
      },
      resolve: () => {
        throw new Error("no render hook drew in this test")
      },
    },
    fs: { read: () => Promise.resolve(`${BRIDGE_TEST_TOKEN}\n`) },
    prompt: {
      submit: ({ text }: { readonly text: string }) => {
        prompts.push(text)
        return Promise.resolve(options.submitted ?? { text })
      },
    },
    session: {
      model: options.model ?? (() => Promise.resolve(`claude-facts-${crypto.randomUUID()}`)),
    },
    command: { register: () => Promise.resolve(undefined) },
    turn: { abort: () => Promise.resolve(undefined) },
  }
  return { $, logs, toasts, prompts, calls, requests, statuses, invalidations: () => invalidations }
}

/** A request as the loop delivers it, carrying a payload of the given shape. */
function delivered(payload: unknown, id = "req-7"): HostRequest {
  return { id, payload: payload as BridgeJson }
}

/** The turn.step handler the mod registers, captured through its register call. */
function turnStepHandler(): TurnStepHandler {
  const handlers = new Map<string, unknown>()
  register((event: string, handler: unknown) => {
    handlers.set(event, handler)
  })
  return handlers.get("turn.step") as TurnStepHandler
}

test("an apply that rejects is never acked, and the redelivered request is applied again", async () => {
  const h = scriptedPorts({ polls: [pollResult([NOTICE]), pollResult([NOTICE]), CLOSED] })
  let attempts = 0
  const ports = {
    ...h.ports,
    apply: () => {
      attempts += 1
      if (attempts === 1) {
        return Promise.reject(new Error("prompt not accepted"))
      }
      return Promise.resolve(EFFECT)
    },
  }
  expect(await run(ports)).toBe("closed")
  expect(attempts).toBe(2)
  expect(h.log.replies).toEqual([{ id: NOTICE.id, payload: EFFECT, token: BRIDGE_TEST_TOKEN }])
  expect(h.log.reports).toEqual([
    "Makina could not apply a request from Claude Code: an unexpected error occurred",
  ])
})

test("the payload an async apply resolves to is the one acknowledged", async () => {
  const outcome = { handledBy: MOD_HANDLER, outcome: "submitted" }
  const h = scriptedPorts({ polls: [pollResult([NOTICE]), CLOSED] })
  const ports = { ...h.ports, apply: () => Promise.resolve(outcome) }
  expect(await run(ports)).toBe("closed")
  expect(h.log.replies).toEqual([{ id: NOTICE.id, payload: outcome, token: BRIDGE_TEST_TOKEN }])
})

test("a report is submitted as a prompt, and a hook drop is its own outcome with a visible transcript notice", async () => {
  const submitted = deliveryHarness()
  expect(
    await applyRequest(submitted.$, delivered({ kind: "report", text: "final" }), LIVE_SIGNAL),
  ).toEqual({
    handledBy: MOD_HANDLER,
    outcome: "submitted",
  })
  expect(submitted.prompts).toEqual(["final"])
  expect(submitted.logs).toEqual([])
  const dropped = deliveryHarness({ submitted: { drop: "blocked by a hook" } })
  expect(
    await applyRequest(dropped.$, delivered({ kind: "report", text: "held" }), LIVE_SIGNAL),
  ).toEqual({
    handledBy: MOD_HANDLER,
    outcome: "dropped",
    reason: "blocked by a hook",
  })
  expect(dropped.prompts).toEqual(["held"])
  expect(dropped.logs).toEqual([
    `${PRODUCT_NAME}: the report from Makina was not submitted: blocked by a hook`,
  ])
  expect(dropped.toasts).toEqual([])
})

test("an over-long hook drop reason is excerpted, so the reply the engine receives stays within the payload bound", async () => {
  const dropped = deliveryHarness({ submitted: { drop: "b".repeat(MAX_PAYLOAD_BYTES) } })
  const outcome = await applyRequest(
    dropped.$,
    delivered({ kind: "report", text: "held" }),
    LIVE_SIGNAL,
  )
  expect(isWithinPayloadBound(outcome)).toBe(true)
  expect(outcome).toEqual({
    handledBy: MOD_HANDLER,
    outcome: "dropped",
    reason: excerpt("b".repeat(MAX_PAYLOAD_BYTES), MAX_DROP_REASON_CHARACTERS),
  })
  expect(dropped.logs).toEqual([
    `${PRODUCT_NAME}: the report from Makina was not submitted: ${excerpt("b".repeat(MAX_PAYLOAD_BYTES), MAX_DROP_REASON_CHARACTERS)}`,
  ])
})

test("a notice is shown on the transcript and as a toast, and starts no prompt", async () => {
  const h = deliveryHarness()
  expect(
    await applyRequest(h.$, delivered({ kind: "notice", text: "heads up" }), LIVE_SIGNAL),
  ).toEqual({
    handledBy: MOD_HANDLER,
    outcome: "shown",
  })
  expect(h.logs).toEqual([`${PRODUCT_NAME}: heads up`])
  expect(h.toasts).toEqual(["heads up"])
  expect(h.prompts).toEqual([])
})

test("a long notice or activity keeps its transcript line within the transcript cap, and marks the omission", async () => {
  const h = deliveryHarness()
  const long = "n".repeat(MAX_TRANSCRIPT_LINE_CHARACTERS * 2)
  await applyRequest(h.$, delivered({ kind: "notice", text: long }), LIVE_SIGNAL)
  await applyRequest(h.$, delivered({ kind: "activity", text: long }), LIVE_SIGNAL)
  expect(h.logs).toHaveLength(2)
  for (const line of h.logs) {
    expect(line.length).toBeLessThanOrEqual(MAX_TRANSCRIPT_LINE_CHARACTERS)
    expect(line).toContain("characters omitted")
  }
})

test("a notice toast and its transcript line are printable on one line, and the transcript keeps every word", async () => {
  const h = deliveryHarness()
  const discovery =
    "Planning discovery completed. Host-published outcome:\n1. plan alpha\n2. plan beta"
  await applyRequest(h.$, delivered({ kind: "notice", text: discovery }), LIVE_SIGNAL)
  const line = "Planning discovery completed. Host-published outcome: 1. plan alpha 2. plan beta"
  expect(h.logs).toEqual([`${PRODUCT_NAME}: ${line}`])
  expect(h.toasts).toEqual([line])
})

test("an activity is shown on the transcript only and redraws once, and a ui.refresh is acknowledged after its redraw", async () => {
  const h = deliveryHarness()
  expect(
    await applyRequest(h.$, delivered({ kind: "activity", text: "step 2" }), LIVE_SIGNAL),
  ).toEqual({
    handledBy: MOD_HANDLER,
    outcome: "logged",
  })
  expect(h.invalidations()).toBe(1)
  expect(await applyRequest(h.$, delivered({ kind: "ui.refresh" }), LIVE_SIGNAL)).toEqual({
    handledBy: MOD_HANDLER,
    outcome: "refresh-acknowledged",
  })
  expect(h.invalidations()).toBe(2)
  expect(h.requests).toEqual([BAND_REQUEST_ARGUMENT, BAND_REQUEST_ARGUMENT])
  expect(h.logs).toEqual([`${PRODUCT_NAME}: step 2`])
  expect(h.toasts).toEqual([])
  expect(h.prompts).toEqual([])
})

test.each([
  ["report", { kind: "report", text: "final" }],
  ["notice", { kind: "notice", text: "heads up" }],
  ["activity", { kind: "activity", text: "step 2" }],
  ["ui.refresh", { kind: "ui.refresh" }],
])(
  "a delivered %s re-reads the progress band and invalidates the render hook once",
  async (_kind, payload) => {
    const h = deliveryHarness()
    await applyRequest(h.$, delivered(payload), LIVE_SIGNAL)
    expect(h.requests).toEqual([BAND_REQUEST_ARGUMENT])
    expect(h.invalidations()).toBe(1)
  },
)

test("a status tick pins its line, re-reads the progress band and invalidates the render hook once", async () => {
  const h = deliveryHarness()
  await refreshStatus(h.$, LIVE_SIGNAL)
  expect(h.statuses).toEqual([STATUS_LINE])
  expect(h.requests).toEqual([BAND_REQUEST_ARGUMENT])
  expect(h.invalidations()).toBe(1)
})

test("a payload of no known kind is acknowledged as unrecognized, with nothing applied", async () => {
  const h = deliveryHarness()
  const outcome = { handledBy: MOD_HANDLER, outcome: "unrecognized" }
  expect(await applyRequest(h.$, delivered({ text: "legacy" }, "boot-9"), LIVE_SIGNAL)).toEqual(
    outcome,
  )
  expect(
    await applyRequest(h.$, delivered({ kind: "notice", text: "x", extra: 1 }), LIVE_SIGNAL),
  ).toEqual(outcome)
  expect(h.logs).toEqual([
    `${PRODUCT_NAME}: an update from Makina was not recognized and was skipped; reload the plugin if this repeats`,
    `${PRODUCT_NAME}: an update from Makina was not recognized and was skipped; reload the plugin if this repeats`,
  ])
  expect(h.toasts).toEqual([])
  expect(h.prompts).toEqual([])
  expect(h.requests).toEqual([])
  expect(h.invalidations()).toBe(0)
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

test("a report whose redraw throws is submitted once, logged once, and never redelivered", async () => {
  const h = deliveryHarness()
  const $ = {
    ...h.$,
    ui: {
      ...h.$.ui,
      invalidate: () => {
        throw new Error("render host gone")
      },
    },
  }
  const report = delivered({ kind: "report", text: "final" }, "report-1")
  const scripted = scriptedPorts({ polls: [pollResult([report]), pollResult([report]), CLOSED] })
  const ports = {
    ...scripted.ports,
    apply: (request: HostRequest) => applyRequest($, request, LIVE_SIGNAL),
  }
  expect(await run(ports)).toBe("closed")
  expect(h.prompts).toEqual(["final"])
  expect(scripted.log.replies).toEqual([
    {
      id: "report-1",
      payload: { handledBy: MOD_HANDLER, outcome: "submitted" },
      token: BRIDGE_TEST_TOKEN,
    },
  ])
  expect(
    h.logs.filter((line) => line.includes("the dashboard pane and progress band were not redrawn")),
  ).toEqual([
    `${PRODUCT_NAME}: the dashboard pane and progress band were not redrawn: an unexpected error occurred`,
  ])
})
