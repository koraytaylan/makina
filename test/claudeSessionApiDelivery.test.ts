import { afterEach, beforeEach, expect, test } from "bun:test"
import { encodedByteLength } from "../src/claude/bridgeGuards.ts"
import { MAX_PAYLOAD_BYTES } from "../src/claude/bridgeProtocol.ts"
import { SESSION_ID_FIELD } from "../src/claude/contract.ts"
import {
  MAX_RUN_EVENT_CHARACTERS,
  MAX_RUN_EVENTS,
  recentRunEvents,
} from "../src/claude/runEvents.ts"
import { forEachSequentially } from "../src/sequential.ts"
import { notifier, roleMilestone } from "../src/sessionActivity.ts"
import {
  boundSession,
  clearRunEvents,
  MAIN_SESSION,
  unbindHarnessRuntime,
} from "./claudeSessionApiHarness.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("claude-session-delivery-")

beforeEach(clearRunEvents)
afterEach(() => {
  unbindHarnessRuntime()
  clearRunEvents()
})

test("a framed final report becomes a summary of its body and starts no model turn", async () => {
  const { h, api } = await boundSession(scratch)
  await notifier(api, MAIN_SESSION).report("Run 0001 landed.")
  expect(h.published).toEqual([{ kind: "summary", text: "Run 0001 landed." }])
  expect(recentRunEvents()).toEqual([])
})

test("a framed final report over the bridge bound is shortened to fit, never refused", async () => {
  const { h, api } = await boundSession(scratch)
  await notifier(api, MAIN_SESSION).report("s".repeat(MAX_PAYLOAD_BYTES))
  const [summary] = h.published
  expect(summary?.kind).toBe("summary")
  expect(summary && encodedByteLength(summary)).toBeLessThanOrEqual(MAX_PAYLOAD_BYTES)
  expect(summary?.kind === "summary" && summary.text).toContain("characters omitted")
})

test("a main-session prompt without the report frame is still a report the mod submits", async () => {
  const { h, api } = await boundSession(scratch)
  await api.prompt({ [SESSION_ID_FIELD]: MAIN_SESSION, text: "relay this" })
  expect(h.published).toEqual([{ kind: "report", text: "relay this" }])
})

test("a role milestone records a run event and only redraws the run views, never the transcript", async () => {
  const { h, api } = await boundSession(scratch)
  await roleMilestone(api, MAIN_SESSION, "developer started task widget")
  expect(h.published).toEqual([{ kind: "ui.refresh" }])
  expect(recentRunEvents()).toEqual(["developer started task widget"])
})

test("a notice records a run event and is shown as a notice", async () => {
  const { h, api } = await boundSession(scratch)
  await notifier(api, MAIN_SESSION).notice("Makina plan approval failed: no plan")
  await api.synthetic?.({ [SESSION_ID_FIELD]: MAIN_SESSION, text: "unframed note" })
  expect(h.published).toEqual([
    { kind: "notice", text: "Makina plan approval failed: no plan" },
    { kind: "notice", text: "unframed note" },
  ])
  expect(recentRunEvents()).toEqual(["Makina plan approval failed: no plan", "unframed note"])
})

test("an outcome notice records a run event and is shown as a summary, not a notice", async () => {
  const { h, api } = await boundSession(scratch)
  await notifier(api, MAIN_SESSION).outcome("Approved plans/widget: squash-merged 1 plan(s)")
  expect(h.published).toEqual([
    { kind: "summary", text: "Approved plans/widget: squash-merged 1 plan(s)" },
  ])
  expect(recentRunEvents()).toEqual(["Approved plans/widget: squash-merged 1 plan(s)"])
})

test("the run event ring keeps only the newest events, each bounded", async () => {
  const { api } = await boundSession(scratch)
  const notes = Array.from({ length: MAX_RUN_EVENTS + 2 }, (_, index) => `note ${index}`)
  await forEachSequentially(notes, (note) =>
    Promise.resolve(api.synthetic?.({ [SESSION_ID_FIELD]: MAIN_SESSION, text: note })),
  )
  expect(recentRunEvents()).toEqual(notes.slice(-MAX_RUN_EVENTS))
  await api.synthetic?.({ [SESSION_ID_FIELD]: MAIN_SESSION, text: "x".repeat(MAX_PAYLOAD_BYTES) })
  const newest = recentRunEvents().at(-1) ?? ""
  expect(newest).toContain("characters omitted")
  expect(newest.length).toBeLessThanOrEqual(MAX_RUN_EVENT_CHARACTERS)
})
