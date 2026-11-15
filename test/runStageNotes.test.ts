/**
 * What the OpenCode run view says from a run's stage record: a card's detail, the repair's
 * current pass and the newest stage events.
 */

import { expect, test } from "bun:test"
import {
  MAX_RECENT_LINES,
  recentStageLines,
  repairDetail,
  stageDetail,
} from "../src/opencode/runStageNotes.ts"
import type { StageRecord } from "../src/stageRecord.ts"
import { INTEGRATION_CARD, REPAIR_CARD } from "../src/taskStages.ts"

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

test("a repair's detail names its stage before the pass note, model and stage clock", () => {
  const record: StageRecord = {
    cards: {
      [REPAIR_CARD]: { stage: "repair", at: BEGAN, note: "pass 1 of 3", model: "fake/architect" },
    },
    recent: [],
  }
  expect(repairDetail(record, NOW)).toBe("repair: pass 1 of 3 · fake/architect · 12s in repair")
})

test("a run with no record, no repair card or an ended repair has no repair detail", () => {
  expect(repairDetail(undefined, NOW)).toBe("")
  expect(
    repairDetail({ cards: { widget: { stage: "develop", at: BEGAN } }, recent: [] }, NOW),
  ).toBe("")
  expect(
    repairDetail(
      { cards: { [REPAIR_CARD]: { stage: "done", at: BEGAN, note: "pass 1 of 3" } }, recent: [] },
      NOW,
    ),
  ).toBe("")
})

test("the recent lines list every live run's events newest first, with their age, card, stage and note", () => {
  const first: StageRecord = {
    cards: {},
    recent: [
      { task: "widget", stage: "develop", at: BEGAN, note: "round 1 of 3" },
      { task: INTEGRATION_CARD, stage: "gates", at: BEGAN + 2 * SECOND_MS, note: "" },
    ],
  }
  const second: StageRecord = {
    cards: {},
    recent: [{ task: REPAIR_CARD, stage: "repair", at: BEGAN + SECOND_MS, note: "pass 1 of 3" }],
  }
  expect(recentStageLines([first, undefined, second], NOW)).toEqual([
    "10s ago · final plan gates: gates",
    "11s ago · repair: repair — pass 1 of 3",
    "12s ago · widget: develop — round 1 of 3",
  ])
})

test("the recent lines stop at the newest events the view lists", () => {
  const overflow = 2
  const recent = Array.from({ length: MAX_RECENT_LINES + overflow }, (_, index) => ({
    task: `task-${index}`,
    stage: "develop",
    at: BEGAN + index * SECOND_MS,
  }))
  const lines = recentStageLines([{ cards: {}, recent }], NOW)
  expect(lines).toHaveLength(MAX_RECENT_LINES)
  // The oldest events are the ones left out.
  expect(lines.at(0)).toContain(`task-${MAX_RECENT_LINES + overflow - 1}: develop`)
  expect(lines.at(-1)).toContain(`task-${overflow}: develop`)
})

test("no record and no event give no recent lines", () => {
  expect(recentStageLines([], NOW)).toEqual([])
  expect(recentStageLines([undefined, { cards: {}, recent: [] }], NOW)).toEqual([])
})
