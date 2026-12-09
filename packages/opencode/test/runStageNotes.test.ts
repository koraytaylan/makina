/** What the OpenCode run view says of a task from its card in the run's stage record. */

import { expect, test } from "bun:test"
import { stageDetail } from "../src/runStageNotes.ts"

/** When the fixture's cards began their stage. */
const BEGAN = 100_000

const SECOND_MS = 1000

/** Seconds the fixture's cards have spent in their stage, the `12s` its expectations spell. */
const SECONDS_IN_STAGE = 12

/** The clock the fixture reads its cards at. */
const NOW = BEGAN + SECONDS_IN_STAGE * SECOND_MS

test("a card's detail joins its note, model and time in its stage", () => {
  const card = { stage: "review", at: BEGAN, note: "round 2 of 3", model: "fake/reviewer" }
  expect(stageDetail(card, NOW)).toBe("round 2 of 3 · fake/reviewer · 12s in review")
})

test("a card's detail leaves out the parts it lacks", () => {
  expect(stageDetail({ stage: "develop", at: BEGAN }, NOW)).toBe("12s in develop")
  expect(stageDetail({ stage: "develop", at: BEGAN, note: "", model: "fake/developer" }, NOW)).toBe(
    "fake/developer · 12s in develop",
  )
  expect(stageDetail({ stage: "gates", at: BEGAN, note: "lint" }, NOW)).toBe("lint · 12s in gates")
})

test.each(["done", "failed", "stopped"])("a card that ended as %s has no detail", (stage) => {
  expect(stageDetail({ stage, at: BEGAN, note: "landed", model: "fake/developer" }, NOW)).toBe("")
})

test("a task with no card has no detail", () => {
  expect(stageDetail(undefined, NOW)).toBe("")
})
