/** Why a host opens its sidebar: one reason for each block at work or needing a person. */
import { expect, test } from "bun:test"
import { nowView } from "../src/nowView.ts"
import { openDecision, openReasons } from "../src/nowViewOpen.ts"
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

test("a host's first look opens for work but not for a block that already needed a person", () => {
  expect(openDecision(undefined, ["0002-b|needs"])).toEqual({
    open: false,
    memory: { seen: ["0002-b|needs"] },
  })
  expect(openDecision(undefined, ["0002-b|needs", "0001-a|work"]).open).toBe(true)
  expect(openDecision(undefined, [])).toEqual({ open: false, memory: { seen: [] } })
})

test("a later look opens once for each reason it has not seen, and again after the reason left", () => {
  const first = openDecision(undefined, []).memory
  const started = openDecision(first, ["0001-a|work"])
  expect(started.open).toBe(true)
  // The reason stays: the sidebar a person closed is not opened again.
  const stays = openDecision(started.memory, ["0001-a|work"])
  expect(stays.open).toBe(false)
  // The run fails: a new reason, though the block is the same.
  const failed = openDecision(stays.memory, ["0001-a|needs"])
  expect(failed.open).toBe(true)
  // It is resumed: its work reason left the view meanwhile, so it opens again.
  expect(openDecision(failed.memory, ["0001-a|work"]).open).toBe(true)
  expect(openDecision(failed.memory, []).open).toBe(false)
})

test("an incomplete look neither drops remembered reasons nor burns the first-look guard", () => {
  const firstIncomplete = openDecision(undefined, [], { incomplete: true })
  expect(firstIncomplete).toEqual({ open: false, memory: undefined })
  // Once a real look saw a failing run, an incomplete look preserves that memory so it stays closed.
  const seen = openDecision(firstIncomplete.memory, ["0001-a|needs"], { incomplete: false })
  expect(seen.open).toBe(false)
  const transient = openDecision(seen.memory, [], { incomplete: true })
  expect(transient).toEqual({ open: false, memory: { seen: ["0001-a|needs"] } })
  expect(openDecision(transient.memory, ["0001-a|needs"]).open).toBe(false)
})
