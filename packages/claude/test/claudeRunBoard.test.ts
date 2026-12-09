/** The run board: stage reports, clocks, their bound, and the stage record the Now view reads from it. */
import { beforeEach, expect, test } from "bun:test"
import { reloadSafeRegistry } from "@makina/core/hostRegistry.ts"
import { INTEGRATION_CARD, REPAIR_CARD } from "@makina/core/taskStages.ts"
import { PANE_TEXT_CHARACTERS } from "../src/paneFields.ts"
import {
  boardAgentOf,
  boardKey,
  boardStageRecord,
  MAX_BOARD_ENTRIES,
  RUN_BOARD_AGENTS_REGISTRY_NAME,
  RUN_BOARD_REGISTRY_NAME,
  recordTaskAgent,
  recordTaskStage,
  SCRIPTED_STAGE_HOLD_MS,
  TEARDOWN_STEPS_NOTE,
} from "../src/runBoard.ts"

/** The checkout every stage report of these tests names. */
const ROOT = "/repo"
const PLAN = "0001-add-widget"
const TASK = "T1"
const KEY = boardKey(PLAN, TASK)
/** When the first report of the clock tests arrives, and how long after it the board is read. */
const STARTED_AT = 1000
const LATER_MS = 4000
/** A note past the pane's line bound. */
const LONG_NOTE_LENGTH = 400

/** One stage report of the task. */
function report(stage: string, at = STARTED_AT, more: { note?: string; model?: string } = {}) {
  recordTaskStage({ root: ROOT, plan: PLAN, task: TASK, stage, at, ...more })
}

/** The task's card in the stage record at `now`. */
function cardAt(now: number, task = TASK) {
  return boardStageRecord(PLAN, now)?.cards[task]
}

beforeEach(() => {
  reloadSafeRegistry(RUN_BOARD_REGISTRY_NAME, () => new Map()).clear()
  reloadSafeRegistry(RUN_BOARD_AGENTS_REGISTRY_NAME, () => new Map()).clear()
})

test("a reported stage gives a card its stage, clock start, note, model and log line", () => {
  report("review", STARTED_AT, { note: "round 2", model: "sonnet#medium" })
  expect(cardAt(STARTED_AT + LATER_MS)).toEqual({
    stage: "review",
    at: STARTED_AT,
    note: "round 2",
    model: "sonnet#medium",
    log: [{ kind: "stage", text: "review · round 2", at: STARTED_AT }],
  })
})

test("a plan the board heard nothing of has no record, and the record is of one plan only", () => {
  expect(boardStageRecord(PLAN, STARTED_AT)).toBeUndefined()
  report("develop")
  recordTaskStage({ root: ROOT, plan: "0002-other", task: TASK, stage: "gate", at: STARTED_AT })
  expect(boardStageRecord("0003-none", STARTED_AT)).toBeUndefined()
  expect(Object.keys(boardStageRecord(PLAN, STARTED_AT)?.cards ?? {})).toEqual([TASK])
  expect(boardStageRecord(PLAN, STARTED_AT)?.recent).toEqual([])
})

test("the core's gate stage is the card's gates stage, and registered is setup", () => {
  report("gate")
  expect(cardAt(STARTED_AT)?.stage).toBe("gates")
  report("registered", STARTED_AT)
  expect(cardAt(STARTED_AT)?.stage).toBe("setup")
})

test("a repeated stage keeps its clock, a setup adds up its steps, and a new stage restarts the clock", () => {
  report("setup", STARTED_AT, { note: "worktree" })
  report("setup", STARTED_AT + LATER_MS, { note: "claim" })
  expect(cardAt(STARTED_AT + LATER_MS)).toMatchObject({ at: STARTED_AT, note: "worktree · claim" })
  report("develop", STARTED_AT + LATER_MS)
  const card = cardAt(STARTED_AT + LATER_MS)
  expect(card?.at).toBe(STARTED_AT + LATER_MS)
  expect(card?.note).toBeUndefined()
})

test("a landed task keeps the note naming a failed teardown step; another stage drops an old note", () => {
  report("teardown", STARTED_AT, { note: "branch deletion failed" })
  report("done")
  const shown = STARTED_AT + SCRIPTED_STAGE_HOLD_MS
  expect(cardAt(shown)?.stage).toBe("done")
  expect(cardAt(shown)?.note).toBe("branch deletion failed")
  report("develop", STARTED_AT, { note: "retry 1/3" })
  report("gate")
  expect(cardAt(shown)?.note).toBeUndefined()
})

test("a report's note is bounded and printable", () => {
  report("failed", STARTED_AT, { note: `first line\nsecond ${"z".repeat(LONG_NOTE_LENGTH)}` })
  const note = cardAt(STARTED_AT)?.note ?? ""
  expect(note.length).toBeLessThanOrEqual(PANE_TEXT_CHARACTERS)
  expect(note).toStartWith("first line second ")
})

test("a stage the pane does not know is kept under its own name", () => {
  report("mystery")
  expect(cardAt(STARTED_AT)?.stage).toBe("mystery")
})

test("the board drops the task least recently heard of past its bound", () => {
  report("develop")
  for (let index = 0; index < MAX_BOARD_ENTRIES; index += 1) {
    recordTaskStage({
      root: ROOT,
      plan: PLAN,
      task: `other-${index}`,
      stage: "develop",
      at: STARTED_AT,
    })
  }
  const held = reloadSafeRegistry(RUN_BOARD_REGISTRY_NAME, () => new Map())
  expect(held.size).toBe(MAX_BOARD_ENTRIES)
  expect(held.has(KEY)).toBe(false)
  expect(cardAt(STARTED_AT)).toBeUndefined()
})

test("a task's latest role agent is kept through the stages, and the board's agents are bounded", () => {
  report("develop")
  recordTaskAgent({ plan: PLAN, task: TASK }, "agent-1")
  recordTaskAgent({ plan: PLAN, task: TASK }, "agent-2")
  report("gate", STARTED_AT + LATER_MS)
  expect(boardAgentOf(PLAN, TASK)).toBe("agent-2")
  expect(boardAgentOf(PLAN, "T9")).toBeUndefined()
  for (let index = 0; index <= MAX_BOARD_ENTRIES; index += 1) {
    recordTaskAgent({ plan: PLAN, task: `T${index}` }, `agent-${index}`)
  }
  const agents = reloadSafeRegistry(RUN_BOARD_AGENTS_REGISTRY_NAME, () => new Map())
  expect(agents.size).toBe(MAX_BOARD_ENTRIES)
  expect(boardAgentOf(PLAN, "T0")).toBeUndefined()
})

test("a scripted stage stays on its card with its steps after the task moved on, then the card catches up", () => {
  const stage = (name: string, at: number, note?: string) =>
    recordTaskStage({ root: ROOT, plan: PLAN, task: TASK, stage: name, at, note })
  stage("setup", STARTED_AT, "ownership")
  stage("setup", STARTED_AT, "worktree")
  stage("develop", STARTED_AT + 1)
  expect(cardAt(STARTED_AT + 1)).toMatchObject({ stage: "setup", note: "ownership · worktree" })
  const moved = STARTED_AT + SCRIPTED_STAGE_HOLD_MS
  expect(cardAt(moved)?.stage).toBe("develop")
  stage("teardown", moved)
  stage("done", moved + 1)
  expect(cardAt(moved + 1)).toMatchObject({ stage: "teardown", note: TEARDOWN_STEPS_NOTE })
  const finished = cardAt(moved + SCRIPTED_STAGE_HOLD_MS)
  expect(finished?.stage).toBe("done")
  expect(finished?.note).toBeUndefined()
})

test("a repair's and an integration's cards are kept by their names beside the tasks'", () => {
  recordTaskStage({
    root: ROOT,
    plan: PLAN,
    task: REPAIR_CARD,
    stage: "repair",
    at: STARTED_AT,
    note: "pass 1",
  })
  recordTaskStage({
    root: ROOT,
    plan: PLAN,
    task: INTEGRATION_CARD,
    stage: "gates",
    at: STARTED_AT,
  })
  const cards = boardStageRecord(PLAN, STARTED_AT)?.cards
  expect(cards?.[REPAIR_CARD]).toMatchObject({ stage: "repair", note: "pass 1" })
  expect(cards?.[INTEGRATION_CARD]?.stage).toBe("gates")
})
