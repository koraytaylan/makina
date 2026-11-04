import { expect, test } from "bun:test"
import { BAND_REQUEST_ARGUMENT } from "../src/claude/bandModel.ts"
import type { HostRequest } from "../src/claude/bridgeProtocol.ts"
import { applyRequest, MOD_HANDLER } from "../src/claude/modBridge.ts"
import { refreshStatus } from "../src/claude/modStatus.ts"
import { PRODUCT_NAME } from "../src/commandText.ts"
import { BRIDGE_TEST_TOKEN, CLOSED, pollResult } from "./claudeMcpHarness.ts"
import { delivered, deliveryHarness, LIVE_SIGNAL, STATUS_LINE } from "./claudeModDeliveryHarness.ts"
import { run, scriptedPorts } from "./claudeModLoopHarness.ts"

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
