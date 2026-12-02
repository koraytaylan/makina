/** The run board: stage reports, clocks, their bound, and what a reload rebuilds from the checkpoint. */
import { beforeEach, expect, test } from "bun:test"
import type { DashboardTask } from "@makina/core/dashboardTypes.ts"
import { reloadSafeRegistry } from "@makina/core/hostRegistry.ts"
import { INTEGRATION_CARD, REPAIR_CARD } from "@makina/core/taskStages.ts"
import { PANE_TEXT_CHARACTERS } from "../src/paneFields.ts"
import {
  boardKey,
  MAX_BOARD_ENTRIES,
  RUN_BOARD_AGENTS_REGISTRY_NAME,
  RUN_BOARD_REGISTRY_NAME,
  recordTaskAgent,
  recordTaskStage,
  runBoardView,
  SCRIPTED_STAGE_HOLD_MS,
  TEARDOWN_STEPS_NOTE,
} from "../src/runBoard.ts"
import { dashboardTask, planFixture } from "./claudeDashboardPaneFixtures.ts"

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

/** A live run of one task, as the dashboard reads it. */
function liveRun(overrides: Partial<DashboardTask> = {}, execution = "running" as const) {
  return planFixture({ slug: PLAN, execution, tasks: [dashboardTask({ id: TASK, ...overrides })] })
}

/** One stage report of the task. */
function report(stage: string, at = STARTED_AT, more: { note?: string; model?: string } = {}) {
  recordTaskStage({ root: ROOT, plan: PLAN, task: TASK, stage, at, ...more })
}

/** The task's card at `now`. */
function cardAt(now: number, overrides?: Partial<DashboardTask>) {
  return runBoardView([liveRun(overrides)], now).get(KEY)
}

beforeEach(() => {
  reloadSafeRegistry(RUN_BOARD_REGISTRY_NAME, () => new Map()).clear()
  reloadSafeRegistry(RUN_BOARD_AGENTS_REGISTRY_NAME, () => new Map()).clear()
})

test("a reported stage gives a card its stage, clock, note, model and log line", () => {
  report("review", STARTED_AT, { note: "round 2", model: "sonnet#medium" })
  expect(cardAt(STARTED_AT + LATER_MS)).toEqual({
    status: "in_review",
    stage: "review",
    stageElapsedMs: LATER_MS,
    note: "round 2",
    model: "sonnet#medium",
    log: [{ kind: "stage", text: "review · round 2", at: STARTED_AT }],
  })
})

test("each stage maps to the status its card lists under", () => {
  const statuses = [
    ["queued", "todo"],
    ["setup", "in_progress"],
    ["develop", "in_progress"],
    ["architect", "in_progress"],
    ["amend", "in_progress"],
    ["gate", "in_progress"],
    ["review", "in_review"],
    ["land", "in_review"],
    ["teardown", "in_progress"],
    ["done", "done"],
    ["failed", "failed"],
    ["stopped", "stopped"],
  ] as const
  for (const [stage, status] of statuses) {
    report(stage)
    expect(cardAt(STARTED_AT + SCRIPTED_STAGE_HOLD_MS)?.status).toBe(status)
  }
})

test("the core's gate stage is the card's gates stage", () => {
  report("gate")
  expect(cardAt(STARTED_AT)?.stage).toBe("gates")
})

test("a repeated stage keeps its clock, a setup adds up its steps, and a new stage restarts the clock", () => {
  report("setup", STARTED_AT, { note: "worktree" })
  report("setup", STARTED_AT + LATER_MS, { note: "claim" })
  expect(cardAt(STARTED_AT + LATER_MS)).toMatchObject({
    stageElapsedMs: LATER_MS,
    note: "worktree · claim",
  })
  report("develop", STARTED_AT + LATER_MS)
  const card = cardAt(STARTED_AT + LATER_MS)
  expect(card?.stageElapsedMs).toBe(0)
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

test("after a reload a running task shows its persisted stage, and the clock starts at first sight", () => {
  const review = { status: "in_review", stage: "review" } as const
  expect(cardAt(STARTED_AT, review)).toEqual({
    status: "in_review",
    stage: "review",
    stageElapsedMs: 0,
    note: undefined,
    model: undefined,
  })
  expect(cardAt(STARTED_AT + LATER_MS, review)?.stageElapsedMs).toBe(LATER_MS)
})

test("a stage read from the checkpoint follows it, and the core's own report replaces it", () => {
  cardAt(STARTED_AT, { status: "in_progress", stage: "develop" })
  const moved = cardAt(STARTED_AT + LATER_MS, { status: "in_progress", stage: "gate" })
  expect(moved).toMatchObject({ stage: "gates", stageElapsedMs: 0 })
  report("review", STARTED_AT + LATER_MS, { note: "round 1" })
  expect(cardAt(STARTED_AT + LATER_MS, { status: "in_progress", stage: "gate" })).toMatchObject({
    stage: "review",
    note: "round 1",
  })
})

test("a task at rest with no report has no card, and a stopped or finished run shows none", () => {
  expect(cardAt(STARTED_AT, { status: "todo" })).toBeUndefined()
  expect(cardAt(STARTED_AT, { status: "done", stage: "done" })).toBeUndefined()
  report("develop")
  expect(runBoardView([planFixture({ slug: PLAN, execution: "stopped" })], STARTED_AT).size).toBe(0)
})

test("a task with no checkpoint stage still running reads as setup", () => {
  expect(cardAt(STARTED_AT, { status: "in_progress" })?.stage).toBe("setup")
})

test("a stage the pane does not know is kept and counts as running work", () => {
  report("mystery")
  expect(cardAt(STARTED_AT)).toMatchObject({ status: "in_progress", stage: "mystery" })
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
  expect(cardAt(STARTED_AT, { status: "todo" })).toBeUndefined()
})

test("a task's latest role agent stays on its card through the stages no model works", () => {
  report("develop")
  recordTaskAgent({ plan: PLAN, task: TASK }, "agent-1")
  recordTaskAgent({ plan: PLAN, task: TASK }, "agent-2")
  report("gate", STARTED_AT + LATER_MS)
  expect(cardAt(STARTED_AT + LATER_MS)).toMatchObject({ stage: "gates", agentId: "agent-2" })
})

test("the board's agents are bounded, the least recently heard dropped first", () => {
  for (let index = 0; index <= MAX_BOARD_ENTRIES; index += 1) {
    recordTaskAgent({ plan: PLAN, task: `T${index}` }, `agent-${index}`)
  }
  const agents = reloadSafeRegistry(RUN_BOARD_AGENTS_REGISTRY_NAME, () => new Map())
  expect(agents.size).toBe(MAX_BOARD_ENTRIES)
  expect(agents.has(boardKey(PLAN, "T0"))).toBe(false)
})

test("a scripted stage stays on its card with its steps after the task moved on, then the card catches up", () => {
  const stage = (name: string, at: number, note?: string) =>
    recordTaskStage({ root: ROOT, plan: PLAN, task: TASK, stage: name, at, note })
  stage("setup", STARTED_AT, "ownership")
  stage("setup", STARTED_AT, "worktree")
  stage("develop", STARTED_AT + 1)
  const plans = [liveRun({ status: "in_progress" })]
  expect(runBoardView(plans, STARTED_AT + 1).get(KEY)).toMatchObject({
    stage: "setup",
    note: "ownership · worktree",
  })
  const moved = STARTED_AT + SCRIPTED_STAGE_HOLD_MS
  expect(runBoardView(plans, moved).get(KEY)?.stage).toBe("develop")
  stage("teardown", moved)
  stage("done", moved + 1)
  expect(runBoardView(plans, moved + 1).get(KEY)).toMatchObject({
    stage: "teardown",
    note: TEARDOWN_STEPS_NOTE,
  })
  const finished = runBoardView(plans, moved + SCRIPTED_STAGE_HOLD_MS).get(KEY)
  expect(finished?.stage).toBe("done")
  expect(finished?.note).toBeUndefined()
})

test("a run at rest keeps its finished tasks' cards and drops a stage that died with it", () => {
  recordTaskStage({ root: ROOT, plan: PLAN, task: TASK, stage: "done", at: STARTED_AT })
  recordTaskStage({ root: ROOT, plan: PLAN, task: "T2", stage: "develop", at: STARTED_AT })
  const rest = planFixture({
    slug: PLAN,
    tasks: [dashboardTask({ id: TASK }), dashboardTask({ id: "T2" })],
  })
  const cards = runBoardView([rest], STARTED_AT + LATER_MS)
  expect(cards.get(KEY)?.status).toBe("done")
  expect(cards.has(boardKey(PLAN, "T2"))).toBe(false)
})

test("a repair's card shows with no live run, and an integration's only while its run lives", () => {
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
  const rest = planFixture({ slug: PLAN, tasks: [] })
  const cards = runBoardView([rest], STARTED_AT)
  expect(cards.get(boardKey(PLAN, REPAIR_CARD))?.stage).toBe("repair")
  expect(cards.has(boardKey(PLAN, INTEGRATION_CARD))).toBe(false)
  const live = runBoardView([{ ...rest, execution: "running" }], STARTED_AT)
  expect(live.get(boardKey(PLAN, INTEGRATION_CARD))?.stage).toBe("gates")
})
