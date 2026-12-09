import { afterEach, expect, test } from "bun:test"
import { notifier, roleMilestone } from "@makina/core/sessionActivity.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { encodedByteLength } from "../src/bridgeGuards.ts"
import { MAX_PAYLOAD_BYTES } from "../src/bridgeProtocol.ts"
import { SESSION_ID_FIELD } from "../src/contract.ts"
import { boundSession, MAIN_SESSION, unbindHarnessRuntime } from "./claudeSessionApiHarness.ts"

const scratch = scratchDirectories("claude-session-delivery-")

afterEach(unbindHarnessRuntime)

test("a framed final report becomes a summary of its body and starts no model turn", async () => {
  const { h, api } = await boundSession(scratch)
  await notifier(api, MAIN_SESSION).report("Run 0001 landed.")
  expect(h.published).toEqual([{ kind: "summary", text: "Run 0001 landed." }])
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

test("a role milestone only redraws the run views, never the transcript", async () => {
  const { h, api } = await boundSession(scratch)
  await roleMilestone(api, MAIN_SESSION, "developer started task widget")
  expect(h.published).toEqual([{ kind: "ui.refresh" }])
})

test("a notice is shown as a notice", async () => {
  const { h, api } = await boundSession(scratch)
  await notifier(api, MAIN_SESSION).notice("Makina plan approval failed: no plan")
  await api.synthetic?.({ [SESSION_ID_FIELD]: MAIN_SESSION, text: "unframed note" })
  expect(h.published).toEqual([
    { kind: "notice", text: "Makina plan approval failed: no plan" },
    { kind: "notice", text: "unframed note" },
  ])
})

test("an outcome notice is shown as a summary, not a notice", async () => {
  const { h, api } = await boundSession(scratch)
  await notifier(api, MAIN_SESSION).outcome("Approved plans/widget: squash-merged 1 plan")
  expect(h.published).toEqual([
    { kind: "summary", text: "Approved plans/widget: squash-merged 1 plan" },
  ])
})
