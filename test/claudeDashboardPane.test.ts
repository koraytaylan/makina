import { expect, test } from "bun:test"
import { MAX_COMMAND_TEXT_CHARS } from "../src/claude/bridgeProtocol.ts"
import { dashboardPaneModel } from "../src/claude/dashboardPane.ts"
import {
  encodePaneModel,
  MAX_PANE_ROWS,
  MAX_PANE_TASK_ROWS,
  PANE_FIELD_CHARACTERS,
  PANE_TASK_STATUSES,
  PANE_TEXT_CHARACTERS,
  type PaneModel,
  type PaneTally,
  parsePaneModel,
} from "../src/claude/paneModel.ts"
import { MAX_RUN_EVENTS } from "../src/claude/runEvents.ts"
import { SUMMARY_ARGUMENT_HINT, SUMMARY_COMMAND_NAME } from "../src/commandText.ts"
import type { DashboardTask } from "../src/dashboardTypes.ts"
import { dashboardTask, numberedPlan, planFixture } from "./claudeDashboardPaneFixtures.ts"

/** The length of the over-long titles and quote runs the bound tests build. */
const LONG_TEXT_LENGTH = 400
/** How many plans the quote-heavy encoding test builds, past the row cap. */
const QUOTED_PLAN_COUNT = 12
/** The run row of the 90 second run the test fixes: its run time reads as the summary words it. */
const RUN_ROW = "0001-add-widget; run running; progress 0/1 tasks; elapsed 1m 30s"
/** A row count the reply tests send as a non-string row. */
const NOT_A_ROW = 7
/** Tasks past the task row cap the overflow test builds. */
const EXTRA_TASKS = 3
/** The run time and token count of the task the field test fixes, and how they read. */
const TASK_ELAPSED_MS = 65_000
const TASK_TOKENS = { input: 1000, output: 500, reasoning: 0, cacheRead: 0, cacheWrite: 0 }
/** A zero count for every task status, the tally of no live task. */
const NO_TASKS = Object.fromEntries(PANE_TASK_STATUSES.map((status) => [status, 0])) as PaneTally

/** A live run holding `tasks`. */
function liveRun(tasks: DashboardTask[], index = 1) {
  return numberedPlan(index, { execution: "running", tasks })
}

/** A pane model as JSON with one field replaced, for the refusal tests. */
function withField(field: string, value: unknown): string {
  const model = dashboardPaneModel([liveRun([dashboardTask()])], { events: ["one event"] })
  return JSON.stringify({ ...model, [field]: value })
}

test("an empty checkout's model names the missing plans and has no other row", () => {
  expect(dashboardPaneModel([])).toEqual({
    header: "idle; no run is live; 0 plans.",
    active: false,
    tally: NO_TASKS,
    runs: { rows: [] },
    planning: { rows: [] },
    tasks: { rows: [] },
    plans: { rows: [], empty: "No Makina plans in this checkout yet." },
    events: { rows: [] },
  })
})

test("a plan with no live run gets a plan row, no run row and no task row, and is not active", () => {
  const model = dashboardPaneModel([planFixture({ tasks: [dashboardTask()] })])
  expect(model.header).toBe("idle; no run is live; 1 plan.")
  expect(model.plans.rows).toEqual([
    "0001-add-widget (Add widget): Pending; run not started; progress 0/1 tasks",
  ])
  expect(model.plans.empty).toBeUndefined()
  expect(model.runs).toEqual({ rows: [] })
  expect(model.tasks).toEqual({ rows: [] })
  expect(model.tally).toEqual(NO_TASKS)
  expect(model.active).toBe(false)
})

test("a live run gets a run row with its state, progress and run time, and the model is active", () => {
  const model = dashboardPaneModel([
    planFixture({ execution: "running", elapsedMs: 90_000 }),
    numberedPlan(2),
  ])
  expect(model.header).toBe("1 run live; 2 plans.")
  expect(model.runs.rows).toEqual([RUN_ROW])
  expect(model.active).toBe(true)
})

test("rows past the row cap are counted in the overflow line, not drawn", () => {
  const plans = Array.from({ length: MAX_PANE_ROWS + 1 }, (_, index) => numberedPlan(index + 1))
  const model = dashboardPaneModel(plans)
  expect(model.plans.rows).toHaveLength(MAX_PANE_ROWS)
  expect(model.plans.overflow).toBe(
    `1 plan not shown; /${SUMMARY_COMMAND_NAME} ${SUMMARY_ARGUMENT_HINT} lists them as text.`,
  )
})

test("a live run's tasks are rows with their stage, run time and spend, running first, and a gated packet is left out", () => {
  const model = dashboardPaneModel([
    liveRun([
      dashboardTask({ id: "T1", title: "Done one", status: "done" }),
      dashboardTask({ id: "T2", title: "To do", status: "todo" }),
      dashboardTask({ id: "T3", title: "Failed", status: "failed" }),
      dashboardTask({
        id: "T4",
        title: "Running",
        status: "in_progress",
        stage: "develop",
        elapsedMs: TASK_ELAPSED_MS,
        tokens: TASK_TOKENS,
      }),
      dashboardTask({ id: "T5", title: "Reviewing", status: "in_review", stage: " " }),
      dashboardTask({ id: "G1", title: "Gated", status: "todo", gated: true }),
    ]),
    planFixture({ slug: "0009-idle", tasks: [dashboardTask({ id: "X1" })] }),
  ])
  expect(model.tasks.rows).toEqual([
    {
      status: "in_progress",
      id: "T4",
      title: "Running",
      stage: "develop",
      elapsed: "1m 5s",
      tokens: "1.5k tok",
    },
    { status: "in_review", id: "T5", title: "Reviewing" },
    { status: "failed", id: "T3", title: "Failed" },
    { status: "todo", id: "T2", title: "To do" },
    { status: "done", id: "T1", title: "Done one" },
  ])
  expect(model.tasks.overflow).toBeUndefined()
  expect(model.tally).toEqual({
    ...NO_TASKS,
    ...Object.fromEntries(
      ["todo", "in_progress", "in_review", "done", "failed"].map((status) => [status, 1]),
    ),
  } as PaneTally)
})

test("tasks past the task row cap are counted as more, and the tally still counts every task", () => {
  const total = MAX_PANE_TASK_ROWS + EXTRA_TASKS
  const tasks = Array.from({ length: total }, (_, index) =>
    dashboardTask({ id: `T${index}`, status: "done" }),
  )
  const model = dashboardPaneModel([liveRun(tasks)])
  expect(model.tasks.rows).toHaveLength(MAX_PANE_TASK_ROWS)
  expect(model.tasks.overflow).toBe(`+${EXTRA_TASKS} more`)
  expect(model.tally.done).toBe(total)
})

test("the planning section names the conversation's phase, then each pending planning branch once", () => {
  const pending = [
    numberedPlan(1, { staged: true, planningBranch: "plans/widget" }),
    numberedPlan(2, { staged: true, planningBranch: "plans/widget" }),
  ]
  const phases = [
    [{ phase: "discovering" }, "Planning: discovering how to split the work", true],
    [{ phase: "deciding" }, "Planning: waiting for your decisions", true],
    [{ phase: "authoring", plans: 2 }, "Planning: authoring 2 plans", true],
    [{ phase: "ready", branch: "plans/other" }, "Planning: ready on plans/other", false],
  ] as const
  for (const [planning, row, active] of phases) {
    const model = dashboardPaneModel(pending, { planning })
    expect(model.planning.rows).toEqual([row, "plans/widget: awaiting approval"])
    expect(model.active).toBe(active)
  }
  const ready = dashboardPaneModel(pending, {
    planning: { phase: "ready", branch: "plans/widget" },
  })
  expect(ready.planning.rows).toEqual(["plans/widget: awaiting approval"])
  expect(dashboardPaneModel(pending).planning.rows).toEqual(["plans/widget: awaiting approval"])
})

test("run events are listed newest first, each one bounded printable line", () => {
  const events = ["first", `second\nline ${"z".repeat(LONG_TEXT_LENGTH)}`, "third"]
  const model = dashboardPaneModel([], { events })
  expect(model.events.rows[0]).toBe("third")
  expect(model.events.rows[2]).toBe("first")
  for (const row of model.events.rows) {
    expect(row).not.toContain("\n")
    expect(row.length).toBeLessThanOrEqual(PANE_TEXT_CHARACTERS)
  }
})

test("every row is one bounded line, however long or multi-line its title is", () => {
  const title = `line one\nline "two" ${"x".repeat(LONG_TEXT_LENGTH)}`
  const id = `id\n${"y".repeat(LONG_TEXT_LENGTH)}`
  const model = dashboardPaneModel([
    planFixture({ title, execution: "running", tasks: [dashboardTask({ id, title })] }),
  ])
  const rows = [...model.plans.rows, ...model.runs.rows, model.tasks.rows[0].title]
  for (const row of rows) {
    expect(row).not.toContain("\n")
    expect(row.length).toBeLessThanOrEqual(PANE_TEXT_CHARACTERS)
  }
  expect(model.tasks.rows[0].id.length).toBeLessThanOrEqual(PANE_FIELD_CHARACTERS)
})

test("a row over the bound keeps its start and ends in a cut mark, never a middle omission", () => {
  const title = `Start of the title ${"w".repeat(LONG_TEXT_LENGTH)} end of the title`
  const [row] = dashboardPaneModel([planFixture({ title })]).plans.rows
  expect(row).toHaveLength(PANE_TEXT_CHARACTERS)
  expect(row).toContain("Start of the title")
  expect(row).not.toContain("end of the title")
  expect(row).not.toContain("omitted")
  expect(row.endsWith("…")).toBe(true)
})

test("the header says planning, not idle, while the conversation's planning works and no run is live", () => {
  const plans = [numberedPlan(1)]
  expect(dashboardPaneModel(plans, { planning: { phase: "discovering" } }).header).toBe(
    "planning; no run is live; 1 plan.",
  )
  expect(
    dashboardPaneModel(plans, { planning: { phase: "ready", branch: "plans/widget" } }).header,
  ).toBe("idle; no run is live; 1 plan.")
  expect(
    dashboardPaneModel([liveRun([dashboardTask()])], { planning: { phase: "deciding" } }).header,
  ).toBe("1 run live; 1 plan.")
})

/** A model at every row limit whose every text is characters JSON escapes, so its encoding is at its longest. */
function heaviestModel(text: string): PaneModel {
  const plans = Array.from({ length: QUOTED_PLAN_COUNT }, (_, index) => {
    const tasks = Array.from({ length: MAX_PANE_TASK_ROWS }, (_unused, task) =>
      dashboardTask({ id: `${text}${task}`, title: text, stage: text, status: "in_progress" }),
    )
    return numberedPlan(index + 1, {
      title: text,
      execution: "running",
      elapsedMs: 1000,
      tasks,
      planningBranch: `plans/${text}${index}`,
    })
  })
  const events = Array.from({ length: MAX_RUN_EVENTS }, () => text)
  return dashboardPaneModel(plans, { planning: { phase: "deciding" }, events })
}

test("a model at every row limit whose text is all quotes still fits the bridge reply cap, dropping events first and counting them", () => {
  const model = heaviestModel('"'.repeat(LONG_TEXT_LENGTH))
  const encoded = encodePaneModel(model)
  expect(encoded.length).toBeLessThanOrEqual(MAX_COMMAND_TEXT_CHARS)
  expect(parsePaneModel(encoded)).toEqual(model)
  expect(model.events.rows).toEqual([])
  expect(model.events.overflow).toBe(`+${MAX_RUN_EVENTS} more`)
  expect(model.runs.rows.length).toBeGreaterThan(0)
})

test("a lone surrogate in any text is made well formed, so the model still fits the bridge reply cap", () => {
  const model = heaviestModel("\uD800".repeat(LONG_TEXT_LENGTH))
  const encoded = encodePaneModel(model)
  expect(encoded.length).toBeLessThanOrEqual(MAX_COMMAND_TEXT_CHARS)
  // JSON escapes a lone surrogate as six characters, so an escape means a row was not made well formed.
  expect(encoded).not.toContain("\\ud800")
  expect(parsePaneModel(encoded)).toEqual(model)
})

test("a model under the reply cap keeps every row it was given", () => {
  const tasks = Array.from({ length: MAX_PANE_TASK_ROWS }, (_, index) =>
    dashboardTask({ id: `T${index}` }),
  )
  const model = dashboardPaneModel([liveRun(tasks)], { events: ["one", "two"] })
  expect(model.tasks.rows).toHaveLength(MAX_PANE_TASK_ROWS)
  expect(model.events.rows).toEqual(["two", "one"])
  expect(encodePaneModel(model).length).toBeLessThanOrEqual(MAX_COMMAND_TEXT_CHARS)
})

test("a pane model survives encoding and parsing unchanged", () => {
  const model = dashboardPaneModel(
    [planFixture({ execution: "running", elapsedMs: 5000, tasks: [dashboardTask()] })],
    { planning: { phase: "discovering" }, events: ["started"] },
  )
  expect(parsePaneModel(encodePaneModel(model))).toEqual(model)
})

test("a reply that is not a pane model is refused, whatever its shape", () => {
  const overlong = "y".repeat(PANE_TEXT_CHARACTERS + 1)
  const longField = "f".repeat(PANE_FIELD_CHARACTERS + 1)
  const tooMany = Array.from({ length: MAX_PANE_ROWS + 1 }, () => "row")
  const task = { status: "todo", id: "T1", title: "t" }
  const tooManyTasks = Array.from({ length: MAX_PANE_TASK_ROWS + 1 }, () => task)
  const refused = [
    "not json",
    "[]",
    withField("header", 1),
    withField("header", overlong),
    withField("active", "yes"),
    withField("extra", true),
    withField("plans", { rows: tooMany }),
    withField("plans", { rows: [overlong] }),
    withField("runs", { rows: [NOT_A_ROW] }),
    withField("plans", { rows: [], empty: overlong }),
    withField("plans", { rows: [], empty: NOT_A_ROW }),
    withField("plans", { rows: [], overflow: overlong }),
    withField("events", { rows: [], overflow: NOT_A_ROW }),
    withField("planning", { rows: [], note: "x" }),
    withField("planning", "rows"),
    withField("tasks", { rows: tooManyTasks }),
    withField("tasks", { rows: [{ ...task, status: "paused" }] }),
    withField("tasks", { rows: [{ ...task, id: longField }] }),
    withField("tasks", { rows: [{ ...task, id: NOT_A_ROW }] }),
    withField("tasks", { rows: [{ ...task, title: overlong }] }),
    withField("tasks", { rows: [{ ...task, stage: longField }] }),
    withField("tasks", { rows: [{ ...task, elapsed: NOT_A_ROW }] }),
    withField("tasks", { rows: [{ ...task, tokens: longField }] }),
    withField("tasks", { rows: [{ ...task, owner: "x" }] }),
    withField("tasks", { rows: [task], empty: "none" }),
    withField("tasks", { rows: [task], overflow: overlong }),
    withField("tasks", []),
    withField("tally", { ...NO_TASKS, done: -1 }),
    withField("tally", { ...NO_TASKS, done: 1.5 }),
    withField("tally", { todo: 0 }),
    withField("tally", { ...NO_TASKS, paused: 0 }),
    JSON.stringify({ header: "h", plans: { rows: [] }, runs: { rows: [] } }),
  ]
  for (const text of refused) {
    expect(parsePaneModel(text)).toBeUndefined()
  }
  expect(parsePaneModel(withField("header", "h"))?.header).toBe("h")
})
