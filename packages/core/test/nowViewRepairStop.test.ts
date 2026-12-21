/** The stop a person has for a repair they started: offered while the repair is live, never otherwise. */
import { expect, test } from "bun:test"
import { nowView } from "../src/nowView.ts"
import type { NowAction } from "../src/nowViewTypes.ts"
import { REPAIR_WAIT_STAGE } from "../src/repairCard.ts"
import { REPAIR_CARD } from "../src/taskStages.ts"
import {
  cardsOf,
  failedPlan,
  inputs,
  NOW,
  only,
  plan,
  run,
  saved,
  stage,
  task,
} from "./nowViewFixture.ts"

const SLUG = "0001-a"
const STOP: NowAction = { kind: "stop", label: "stop", primary: false, plan: SLUG }

/** A plan that rests as stopped, with its one task failed, as a repair of a stopped run finds it. */
function stoppedPlan() {
  return plan(SLUG, {
    execution: "stopped",
    checkpoint: saved(SLUG, { phase: "stopped", stopReason: "the task failed" }),
    tasks: [task("t1", { status: "failed" })],
  })
}

test("a manual repair lock offers stop before its stage card arrives", () => {
  const plans = [plan(SLUG, { execution: "repairing", manualRepair: true })]
  const block = only(nowView(inputs({ plans }), NOW))
  expect(block.headline).toBe("Repairing")
  expect(block.actions).toEqual([STOP])
})

test.each([
  ["a failed", failedPlan(SLUG)],
  ["a stopped", stoppedPlan()],
])("a live repair of %s run offers the stop of the plan", (_name, resting) => {
  const runs = [run(SLUG, { [REPAIR_CARD]: stage("repairing", { note: "pass 1" }) })]
  const block = only(nowView(inputs({ plans: [resting], runs }), NOW))
  expect(block.headline).toBe("Repairing")
  expect(block.actions).toEqual([STOP])
})

test("a repair whose writer is gone offers no stop, and the run waits for a person", () => {
  const runs = [{ ...run(SLUG, { [REPAIR_CARD]: stage("repairing") }), writerLive: false }]
  const block = only(nowView(inputs({ plans: [failedPlan(SLUG)], runs }), NOW))
  expect(block.headline).toBe("Failed")
  expect(block.actions).toEqual([])
  expect(cardsOf(block, "needs-you")[0]?.actions.map((action) => action.kind)).not.toContain("stop")
})

test("a leftover wait of a repair and a plan with no repair offer no stop of a resting run", () => {
  const waiting = [run(SLUG, { [REPAIR_CARD]: stage(REPAIR_WAIT_STAGE) })]
  const none = [run(SLUG, {})]
  for (const runs of [waiting, none]) {
    const block = only(nowView(inputs({ plans: [failedPlan(SLUG)], runs }), NOW))
    expect(block.actions).toEqual([])
    expect(cardsOf(block, "needs-you")[0]?.actions.map((action) => action.kind)).not.toContain(
      "stop",
    )
  }
})
