/** Host-driven planning resolves with how it ended, the same ending its one report tells the conversation. */

import { expect, test } from "bun:test"
import { noop } from "@makina/core/noop.ts"
import type { DirectPlanningOutcome } from "@makina/core/planningDirectEnding.ts"
import { listPlanningRecords } from "@makina/core/planningRecords.ts"
import { STEP_WAIT_MS, within } from "@makina/core/test/timing.ts"
import {
  plan,
  plannerFor,
  proposal,
  registerDirectPlanningHooks,
  reports,
  TEST_TIMEOUT_MS,
  width,
} from "./planningDirectFixture.ts"

registerDirectPlanningHooks()

test(
  "a ready planning resolves with its branch and the summary its report states",
  async () => {
    const { root, api, planner } = await plannerFor()
    api.discoveryReplies.push(proposal())
    const outcome = await plan(planner).settled
    const [record] = await listPlanningRecords(root)
    expect(outcome).toEqual({
      kind: "ready",
      branch: "plans/math-tools",
      summary: expect.stringContaining(`is ready at ${record?.readyOid}`),
    })
    const { summary } = outcome as Extract<DirectPlanningOutcome, { kind: "ready" }>
    expect(reports(api)).toEqual([expect.stringContaining(summary)])
  },
  TEST_TIMEOUT_MS,
)

test("a declined goal resolves declined with discovery's reason", async () => {
  const { api, planner } = await plannerFor()
  api.discoveryReplies.push(JSON.stringify({ rejected: "nothing to plan" }))
  expect(await plan(planner).settled).toEqual({ kind: "declined", cause: "nothing to plan" })
  expect(reports(api)).toEqual([expect.stringContaining("Planning declined: nothing to plan")])
})

test("unanswered decisions resolve cancelled, naming the decisions", async () => {
  const { api, planner } = await plannerFor()
  api.discoveryReplies.push(proposal({ decisions: [width] }))
  const outcome = await plan(planner).settled
  expect(outcome).toEqual({
    kind: "cancelled",
    cause: expect.stringContaining("1 decision(s) unanswered"),
  })
  expect(reports(api)).toEqual([expect.stringContaining("Planning cancelled: 1 decision(s)")])
})

test("a failure resolves failed with its cause and no branch", async () => {
  const { api, planner } = await plannerFor()
  api.discoveryReplies.push("no json", "still none")
  expect(await plan(planner).settled).toEqual({
    kind: "failed",
    cause: "discovery reply is not exactly one JSON object",
  })
  expect(reports(api)).toEqual([
    expect.stringContaining("Planning failed: discovery reply is not exactly one JSON object"),
  ])
})

test(
  "a batch that failed after its branch existed resolves failed and names the branch it left",
  async () => {
    const { api, planner } = await plannerFor()
    api.controls.add("failReview")
    api.discoveryReplies.push(proposal())
    const outcome = await plan(planner).settled
    expect(outcome).toEqual({
      kind: "failed",
      cause: expect.stringContaining("plan review budget exhausted"),
      branch: "plans/math-tools",
    })
  },
  TEST_TIMEOUT_MS,
)

test(
  "a stop resolves stopped with the stop's reason, never failed",
  async () => {
    const { api, planner } = await plannerFor()
    const controller = new AbortController()
    api.discoveryReplies.push(proposal())
    const started = Promise.withResolvers<void>()
    api.packetStarted = () => {
      started.resolve()
      return new Promise(noop)
    }
    const run = plan(planner, { signal: controller.signal })
    await within(started.promise, "the authoring packet's start", STEP_WAIT_MS)
    controller.abort(new Error("stop requested"))
    expect(await run.settled).toEqual({
      kind: "stopped",
      cause: "stop requested",
      branch: "plans/math-tools",
    })
  },
  TEST_TIMEOUT_MS,
)
