/**
 * The blocks of a plan's run past its tasks: each step after the final gates is named, and a landed
 * plan's cleanup offers no stop.
 */
import { expect, test } from "bun:test"
import { nowView } from "../src/nowView.ts"
import type { FactoryActivity } from "../src/progress.ts"
import type { StageCard } from "../src/stageRecord.ts"
import { inputs, NOW, only, plan, run, saved, stage, task } from "./nowViewFixture.ts"

/** How long ago the run's step began. */
const ACTIVITY_AGE = 60_000

/** The block of a run whose two tasks landed, at `phase`, with what its host reports of its step. */
function pastTasks(
  phase: "integrating" | "landed",
  reported: { card?: string; activity?: FactoryActivity["stage"] },
) {
  const cards: Record<string, StageCard> = {}
  if (reported.card !== undefined) {
    cards.integration = stage(reported.card)
  }
  let activity: FactoryActivity | undefined
  if (reported.activity !== undefined) {
    activity = {
      stage: reported.activity,
      label: "step",
      completed: 0,
      total: 1,
      startedAt: NOW - ACTIVITY_AGE,
      updatedAt: NOW,
      lastProgressAt: NOW,
    }
  }
  return only(
    nowView(
      inputs({
        plans: [
          plan("0001-a", {
            execution: "running",
            checkpoint: saved("0001-a", { phase }),
            tasks: [task("t1", { status: "done" }), task("t2", { status: "done" })],
          }),
        ],
        runs: [{ ...run("0001-a", cards), ...(activity !== undefined && { activity }) }],
      }),
      NOW,
    ),
  )
}

test("what follows the final gates is named, from the card or the run's activity", () => {
  const steps = [
    [pastTasks("integrating", { card: "review" }), "Final review"],
    [pastTasks("integrating", { card: "fix" }), "Fixing the combined work"],
    [pastTasks("integrating", { card: "land" }), "Landing the plan"],
    [pastTasks("integrating", { card: "deliver" }), "Delivering the plan"],
    [pastTasks("integrating", { activity: "review" }), "Final review"],
    [pastTasks("integrating", { activity: "fix" }), "Fixing the combined work"],
    [pastTasks("integrating", { activity: "landing" }), "Landing the plan"],
    [pastTasks("integrating", { activity: "delivering" }), "Delivering the plan"],
  ] as const
  for (const [block, headline] of steps) {
    expect(block.headline).toBe(headline)
    expect(block.sentence).not.toContain("passed")
  }
})

test("a landed plan still cleaning up says so and offers no stop", () => {
  const block = pastTasks("landed", {})
  expect(block.headline).toBe("Cleaning up")
  expect(block.actions).toEqual([])
})
