import { expect, test } from "bun:test"
import { BAND_REQUEST_ARGUMENT } from "../src/claude/bandModel.ts"
import { isWithinPayloadBound } from "../src/claude/bridgeGuards.ts"
import { type BridgeJson, MAX_PAYLOAD_BYTES } from "../src/claude/bridgeProtocol.ts"
import { applyRequest, MAX_DROP_REASON_CHARACTERS, MOD_HANDLER } from "../src/claude/modBridge.ts"
import { MAX_SUMMARY_LINES } from "../src/claude/modSummary.ts"
import { MAX_TRANSCRIPT_LINE_CHARACTERS, TOAST_CHARACTERS } from "../src/claude/modSupport.ts"
import { PLAN_COMMAND_NAME } from "../src/commandText.ts"
import { codePointPrefix, END_CUT_MARK, excerpt } from "../src/excerpt.ts"
import { captureMod, commandRunHandler } from "./claudeBridgeHarness.ts"
import { BRIDGE_TEST_TOKEN, CLOSED, EFFECT, NOTICE, pollResult } from "./claudeMcpHarness.ts"
import { delivered, deliveryHarness, LIVE_SIGNAL } from "./claudeModDeliveryHarness.ts"
import { run, scriptedPorts } from "./claudeModLoopHarness.ts"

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
  expect(dropped.logs).toEqual(["the report from Makina was not submitted: blocked by a hook"])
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
    `the report from Makina was not submitted: ${excerpt("b".repeat(MAX_PAYLOAD_BYTES), MAX_DROP_REASON_CHARACTERS)}`,
  ])
})

test("a notice is shown as a toast alone, never on the transcript, and starts no prompt", async () => {
  const h = deliveryHarness()
  expect(
    await applyRequest(h.$, delivered({ kind: "notice", text: "heads up" }), LIVE_SIGNAL),
  ).toEqual({
    handledBy: MOD_HANDLER,
    outcome: "shown",
  })
  expect(h.logs).toEqual([])
  expect(h.toasts).toEqual(["heads up"])
  expect(h.prompts).toEqual([])
})

test("a long activity keeps its debug line within the line cap, and marks the omission", async () => {
  const h = deliveryHarness()
  const long = "n".repeat(MAX_TRANSCRIPT_LINE_CHARACTERS * 2)
  await applyRequest(h.$, delivered({ kind: "activity", text: long }), LIVE_SIGNAL)
  expect(h.debugLogs).toHaveLength(1)
  expect(h.debugLogs[0]?.length).toBeLessThanOrEqual(MAX_TRANSCRIPT_LINE_CHARACTERS)
  expect(h.debugLogs[0]).toContain("characters omitted")
  expect(h.logs).toEqual([])
})

test("a notice toast is printable on one line", async () => {
  const h = deliveryHarness()
  const discovery =
    "Planning discovery completed. Host-published outcome:\n1. plan alpha\n2. plan beta"
  await applyRequest(h.$, delivered({ kind: "notice", text: discovery }), LIVE_SIGNAL)
  expect(h.toasts).toEqual([
    "Planning discovery completed. Host-published outcome: 1. plan alpha 2. plan beta",
  ])
  expect(h.logs).toEqual([])
})

test("an activity is a debug line only and redraws once, and a ui.refresh is acknowledged after its redraw", async () => {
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
  expect(h.debugLogs).toEqual(["step 2"])
  expect(h.logs).toEqual([])
  expect(h.toasts).toEqual([])
  expect(h.prompts).toEqual([])
})

test("a summary is written on one transcript row with a toast of its first line, and starts no prompt", async () => {
  const h = deliveryHarness()
  const text = "\nRun landed.\n\nAll 3 tasks done.\u0007"
  expect(await applyRequest(h.$, delivered({ kind: "summary", text }), LIVE_SIGNAL)).toEqual({
    handledBy: MOD_HANDLER,
    outcome: "logged",
  })
  expect(h.logs).toEqual(["Run landed. · All 3 tasks done. "])
  expect(h.toasts).toEqual(["Run landed."])
  expect(h.prompts).toEqual([])
  expect(h.timers).toEqual([])
})

test("a summary of many lines shows its first lines and counts the rest, and its long first line is toasted cut at its end", async () => {
  const h = deliveryHarness()
  const first = `${"Run landed with a long headline ".repeat(10)}end`
  const lines = [first, ...Array.from({ length: MAX_SUMMARY_LINES + 1 }, (_, line) => `${line}`)]
  await applyRequest(h.$, delivered({ kind: "summary", text: lines.join("\n") }), LIVE_SIGNAL)
  expect(h.logs).toHaveLength(1)
  expect(h.logs[0]).toStartWith(`${first} · 0 · 1 · `)
  expect(h.logs[0]).toEndWith("· ...and 3 more lines of the summary")
  expect(h.toasts[0]).toBe(
    `${codePointPrefix(first, TOAST_CHARACTERS - END_CUT_MARK.length).trimEnd()}${END_CUT_MARK}`,
  )
})

test("a summary too long for one row spills into further rows at its line breaks, losing none", async () => {
  const h = deliveryHarness()
  const line = "x".repeat(MAX_TRANSCRIPT_LINE_CHARACTERS - 1)
  await applyRequest(
    h.$,
    delivered({ kind: "summary", text: `${line}\nsecond\nthird` }),
    LIVE_SIGNAL,
  )
  expect(h.logs).toEqual([line, "second · third"])
})

/** The objective of the plan start the held-summary tests run. */
const PLAN_GOAL = "a goal"

test("a summary that arrives while a makina command runs is toasted at once and written only after the command returns", async () => {
  let held: Promise<BridgeJson> | undefined
  const h = deliveryHarness({
    command: (args) => {
      // The redraw after a delivery asks the engine too; only the start command publishes a summary.
      if (args !== PLAN_GOAL) {
        return
      }
      // The engine publishes the run's summary while the start command is still in its hook.
      held = applyRequest(
        h.$,
        delivered({ kind: "summary", text: "Planning failed.\nNo model." }),
        LIVE_SIGNAL,
      )
      return { ok: true, text: "Planning started." }
    },
  })
  const reply = await commandRunHandler(captureMod(), PLAN_COMMAND_NAME)(h.$, { args: PLAN_GOAL })
  expect(reply).toEqual({ text: "Planning started." })
  expect(await held).toEqual({ handledBy: MOD_HANDLER, outcome: "held" })
  expect(h.toasts).toContain("Planning failed.")
  expect(h.logs).toEqual([])
  expect(h.timers).toHaveLength(1)
  h.timers[0]?.()
  expect(h.logs).toEqual(["Planning failed. · No model."])
})
