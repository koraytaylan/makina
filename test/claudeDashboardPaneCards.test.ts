/** The pane model's cards: the header state, a task's card fields and their bounds. */
import { expect, test } from "bun:test"
import { MAX_COMMAND_TEXT_CHARS } from "../src/claude/bridgeProtocol.ts"
import { dashboardPaneModel } from "../src/claude/dashboardPane.ts"
import { PANE_FIELD_CHARACTERS, PANE_TEXT_CHARACTERS } from "../src/claude/paneFields.ts"
import {
  encodePaneModel,
  MAX_PANE_TASK_ROWS,
  PANE_TASK_STATUSES,
  type PaneTally,
  type PaneTaskStatus,
  parsePaneModel,
} from "../src/claude/paneModel.ts"
import { boardKey, type TaskCard } from "../src/claude/runBoard.ts"
import type { DashboardTask } from "../src/dashboardTypes.ts"
import { IN_PROGRESS_KEY } from "../src/externalKeys.ts"
import { MAX_CARD_LOG_LINES } from "../src/taskLog.ts"
import {
  dashboardTask,
  modelJsonWith,
  numberedPlan,
  paneHead,
  planFixture,
} from "./claudeDashboardPaneFixtures.ts"

/** The length of the over-long texts the bound tests build. */
const LONG_TEXT_LENGTH = 400
/** A count the refusal test sends where text belongs. */
const NOT_A_ROW = 7
/** A task's run time and tokens, and how the run time reads. */
const TASK_ELAPSED_MS = 65_000
const TASK_TOKENS = { input: 1000, output: 500, reasoning: 0, cacheRead: 0, cacheWrite: 0 }
/** A zero count for every task status, the tally of no live task. */
const NO_TASKS = Object.fromEntries(PANE_TASK_STATUSES.map((status) => [status, 0])) as PaneTally

/** A live run holding `tasks`. */
function liveRun(tasks: DashboardTask[]) {
  return numberedPlan(1, { execution: "running", tasks })
}

/** A pane model as JSON with one field replaced, for the refusal tests. */
function withField(field: string, value: unknown): string {
  return modelJsonWith(field, value, liveRun([dashboardTask()]))
}

test("the header state: every live run stopping reads stopping, a failed or unreadable run with nothing live reads error", () => {
  const stopping = planFixture({ execution: "stop requested" })
  const running = numberedPlan(2, { execution: "running" })
  expect(dashboardPaneModel([stopping]).state).toBe("stopping")
  expect(dashboardPaneModel([stopping, running]).state).toBe("running")
  expect(dashboardPaneModel([stopping], { planning: { phase: "deciding" } }).state).toBe("running")
  const failed = planFixture({ execution: "failed" })
  expect(dashboardPaneModel([failed]).state).toBe("error")
  expect(dashboardPaneModel([failed, running]).state).toBe("running")
  expect(dashboardPaneModel([planFixture({ checkpointError: "bad record" })]).state).toBe("error")
  expect(dashboardPaneModel([planFixture({ execution: "stopped" })]).state).toBe("idle")
})

test("a card sets its task's status, stage, stage clock, note and short model, and the tally follows it", () => {
  const plan = liveRun([
    dashboardTask({ id: "T1", title: "In setup", status: "todo" }),
    dashboardTask({ id: "T2", title: "Tearing down", status: "done", stage: "done" }),
    dashboardTask({ id: "T3", title: "Waits", status: "in_progress", stage: "gate" }),
    dashboardTask({ id: "T4", title: "Stopped", status: "in_progress", stage: "develop" }),
    dashboardTask({ id: "T5", title: "No card", status: "todo" }),
  ])
  const card = (status: PaneTaskStatus, stage: string, more: Partial<TaskCard> = {}) => ({
    status,
    stage,
    stageElapsedMs: TASK_ELAPSED_MS,
    ...more,
  })
  const board = new Map([
    [
      boardKey(plan.slug, "T1"),
      card("in_progress", "setup", { note: "worktree", model: "claude-sonnet-4-5#medium" }),
    ],
    [boardKey(plan.slug, "T2"), card("in_progress", "teardown")],
    [boardKey(plan.slug, "T3"), card("todo", "queued")],
    [boardKey(plan.slug, "T4"), card("stopped", "stopped", { note: "stopped at develop" })],
  ])
  const model = dashboardPaneModel([plan], { board })
  expect(model.tasks.rows.every((row) => row.plan === "0001-plan")).toBe(true)
  expect(model.tasks.rows).toMatchObject([
    {
      status: "in_progress",
      id: "T1",
      title: "In setup",
      stage: "setup",
      stageElapsed: "1m 5s",
      note: "worktree",
      model: "sonnet-4-5#medium",
    },
    {
      status: "in_progress",
      id: "T2",
      title: "Tearing down",
      stage: "teardown",
      stageElapsed: "1m 5s",
    },
    {
      status: "stopped",
      id: "T4",
      title: "Stopped",
      stage: "stopped",
      stageElapsed: "1m 5s",
      note: "stopped at develop",
    },
    {
      status: "todo",
      id: "T3",
      title: "Waits",
      stage: "queued",
      stageElapsed: "1m 5s",
    },
    { status: "todo", id: "T5", title: "No card" },
  ])
  expect(model.tally).toEqual({ ...NO_TASKS, [IN_PROGRESS_KEY]: 2, stopped: 1, todo: 2 })
  expect(parsePaneModel(encodePaneModel(model))).toEqual(paneHead(model))
})

test("a task row with an over-long or misspelled card field is refused, and a card's own text is bounded", () => {
  const row = { status: "in_progress", id: "T1", title: "t" }
  const refused = [
    { ...row, note: "n".repeat(PANE_TEXT_CHARACTERS + 1) },
    { ...row, model: "m".repeat(PANE_FIELD_CHARACTERS + 1) },
    { ...row, stageElapsed: "s".repeat(PANE_FIELD_CHARACTERS + 1) },
    { ...row, note: NOT_A_ROW },
    { ...row, agent: "a" },
  ]
  for (const task of refused) {
    expect(parsePaneModel(withField("tasks", { rows: [task] }))).toBeUndefined()
  }
  expect(parsePaneModel(withField("state", "resting"))).toBeUndefined()
  const plan = liveRun([dashboardTask({ status: "in_progress" })])
  const board = new Map([
    [
      boardKey(plan.slug, "T1"),
      {
        status: "in_progress" as const,
        stage: "develop",
        stageElapsedMs: 0,
        note: "n".repeat(LONG_TEXT_LENGTH),
        model: "m".repeat(LONG_TEXT_LENGTH),
      },
    ],
  ])
  const encoded = encodePaneModel(dashboardPaneModel([plan], { board }))
  expect(parsePaneModel(encoded)).toBeDefined()
})

test("sixteen cards at their longest still fit one reply, the tasks left out counted as more", () => {
  const tasks = Array.from({ length: MAX_PANE_TASK_ROWS }, (_, index) =>
    dashboardTask({
      id: `task-${index}`,
      title: "t".repeat(PANE_TEXT_CHARACTERS),
      status: "in_progress",
      stage: "review",
      elapsedMs: TASK_ELAPSED_MS,
      tokens: TASK_TOKENS,
    }),
  )
  const plan = liveRun(tasks)
  const board = new Map(
    tasks.map((task) => [
      boardKey(plan.slug, task.id),
      {
        status: "in_review" as const,
        stage: "review",
        stageElapsedMs: TASK_ELAPSED_MS,
        note: "n".repeat(PANE_TEXT_CHARACTERS),
        model: "m".repeat(PANE_FIELD_CHARACTERS),
      },
    ]),
  )
  const model = dashboardPaneModel([plan], { board })
  const encoded = encodePaneModel(model)
  expect(encoded.length).toBeLessThanOrEqual(MAX_COMMAND_TEXT_CHARS)
  expect(parsePaneModel(encoded)).toEqual(paneHead(model))
  const shown = model.tasks.rows.length
  expect(shown).toBeLessThan(MAX_PANE_TASK_ROWS)
  expect(model.tasks.overflow).toBe(`+${MAX_PANE_TASK_ROWS - shown} more`)
})

test("a card's agent reaches its row, and a malformed agent id refuses the model", () => {
  const task = dashboardTask({ id: "T1", status: IN_PROGRESS_KEY })
  const plan = liveRun([task])
  const card: TaskCard = {
    status: IN_PROGRESS_KEY,
    stage: "develop",
    stageElapsedMs: 0,
    agentId: "agent-1",
  }
  const board = new Map([[boardKey(plan.slug, "T1"), card]])
  const model = dashboardPaneModel([plan], { board })
  expect(model.tasks.rows[0]?.agentId).toBe("agent-1")
  expect(parsePaneModel(encodePaneModel(model))?.tasks.rows[0]?.agentId).toBe("agent-1")
  const [row] = model.tasks.rows
  const forged = { ...paneHead(model), tasks: { rows: [{ ...row, agentId: "../escape" }] } }
  expect(parsePaneModel(JSON.stringify(forged))).toBeUndefined()
})

test("a card's newest log lines reach its row, each of a known kind and bounded, and a row with an unknown kind is refused", () => {
  const plan = liveRun([
    dashboardTask({ id: "T1", title: "Gated", status: "in_progress", stage: "gate" }),
  ])
  const log = Array.from({ length: MAX_CARD_LOG_LINES + 2 }, (_, index) => ({
    kind: "output" as const,
    text: `line ${index}`,
    at: index,
  }))
  const board = new Map([
    [
      boardKey(plan.slug, "T1"),
      { status: "in_progress" as const, stage: "gates", stageElapsedMs: TASK_ELAPSED_MS, log },
    ],
  ])
  const model = dashboardPaneModel([plan], { board })
  const shown = ["line 2", "line 3", "line 4", "line 5", "line 6"].map((text) => ({
    kind: "output" as const,
    text,
  }))
  expect(model.tasks.rows[0]?.log).toEqual(shown)
  const encoded = encodePaneModel(model)
  expect(parsePaneModel(encoded)?.tasks.rows[0]?.log).toEqual(shown)
  const tampered = JSON.parse(encoded)
  tampered.tasks.rows[0].log[0].kind = "shout"
  expect(parsePaneModel(JSON.stringify(tampered))).toBeUndefined()
})
