/** Why a host opens its sidebar: one reason for each block at work or needing a person. */
import { expect, test } from "bun:test"
import { nowView } from "../src/nowView.ts"
import { openReasons } from "../src/nowViewOpen.ts"
import {
  failedPlan,
  inputs,
  inReview,
  NOW,
  only,
  plan,
  record,
  run,
  stage,
  task,
} from "./nowViewFixture.ts"

test("a working block and a block that needs a person each give a reason", () => {
  const working = plan("0001-a", {
    execution: "running",
    tasks: [task("t1", { status: "in_progress" })],
  })
  const view = nowView(
    inputs({
      plans: [working, failedPlan("0002-b")],
      runs: [run("0001-a", { t1: stage("developing") })],
    }),
    NOW,
  )
  expect(view.opens).toEqual(["0002-b|needs", "0001-a|work"])
  expect(openReasons(view.blocks)).toEqual([...view.opens])
})

test("a block in review gives no reason, and an idle view gives none", () => {
  const review = nowView(
    inputs({ plans: [inReview("0003-c")], intake: [record("9", { plans: ["0003-c"] })] }),
    NOW,
  )
  expect(only(review).state).toBe("in review")
  expect(review.opens).toEqual([])
  expect(nowView(inputs(), NOW).opens).toEqual([])
})
