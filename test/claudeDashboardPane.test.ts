import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { BAND_REQUEST_ARGUMENT } from "../src/claude/bandModel.ts"
import { BRIDGE_COMMAND_TOOL, MAX_COMMAND_TEXT_CHARS } from "../src/claude/bridgeProtocol.ts"
import { commandLabel, MOD_REQUEST_COMMAND_NAME } from "../src/claude/commandCatalog.ts"
import { dashboardPaneModel } from "../src/claude/dashboardPane.ts"
import { dashboardPaneTree } from "../src/claude/dashboardPaneView.tsx"
import { applyRequest, MOD_HANDLER } from "../src/claude/modBridge.ts"
import { DASHBOARD_PANE_OPENED_TEXT, refreshOpenPane } from "../src/claude/modPane.ts"
import type { ModHookContext } from "../src/claude/modTypes.js"
import {
  encodePaneModel,
  MAX_PANE_ROWS,
  PANE_ID,
  PANE_REQUEST_ARGUMENT,
  PANE_TEXT_CHARACTERS,
  PANE_TITLE,
  parsePaneModel,
} from "../src/claude/paneModel.ts"
import { PRODUCT_NAME, SUMMARY_ARGUMENT_HINT, SUMMARY_COMMAND_NAME } from "../src/commandText.ts"
import type { DashboardPlan } from "../src/dashboardTypes.ts"
import { planDirPath } from "../src/planPaths.ts"
import { forEachSequentially } from "../src/sequential.ts"
import {
  captureMod,
  command,
  commandRunHandler,
  drawnText,
  modContext,
  passThrough,
  RECORDING_ELEMENTS,
  repository,
  startMainSession as startSession,
  textOf,
} from "./claudeBridgeHarness.ts"
import { withStateHome } from "./env.ts"
import { scratchDirectories } from "./execution.ts"
import { pinHermeticGitIdentity } from "./init.ts"

pinHermeticGitIdentity()

const scratch = scratchDirectories("claude-dashboard-pane-")

/** A plan of the dashboard data with no run, overridable per test. */
function planFixture(overrides: Partial<DashboardPlan> = {}): DashboardPlan {
  return {
    slug: "0001-add-widget",
    title: "Add widget",
    status: "Pending",
    progress: "0/1 tasks",
    outcome: "Pending",
    scope: "",
    tasks: [],
    files: [],
    staged: false,
    execution: "not started",
    ...overrides,
  }
}

/** The length of the over-long titles and quote runs the bound tests build. */
const LONG_TEXT_LENGTH = 400
/** How many plans the quote-heavy encoding test builds, past the row cap. */
const QUOTED_PLAN_COUNT = 12
/** The run row of the 90 second run the test fixes: its run time reads as the summary words it. */
const RUN_ROW = "0001-add-widget; run running; progress 0/1 tasks; elapsed 1m 30s"
/** A row count the reply tests send as a non-string row. */
const NOT_A_ROW = 7
/** What the pane draws for one plan with no live run: the header, the plan section and its row, the run section and its no-run line. */
const DRAWN_ONE_PLAN_TEXT = [
  "makina: idle; no run is live; 1 plan.",
  "Plans",
  "0001-add-widget (Add widget): Pending; run not started; progress 0/1 tasks",
  "Runs",
  "No run is live.",
]

/** A numbered plan fixture, so several plans keep distinct slugs. */
function numberedPlan(index: number, overrides: Partial<DashboardPlan> = {}): DashboardPlan {
  return planFixture({ slug: `000${index}-plan`, title: `Plan ${index}`, ...overrides })
}

/** The slug and title of the plan the pane test writes into its checkout. */
const PANE_PLAN_SLUG = "0001-widget"
const PANE_PLAN_TITLE = "Widget pane title"

test("an empty checkout's model names the missing plans and the missing live run", () => {
  expect(dashboardPaneModel([])).toEqual({
    header: "makina: idle; no run is live; 0 plans.",
    plans: { rows: [], empty: "No Makina plans in this checkout yet." },
    runs: { rows: [], empty: "No run is live." },
  })
})

test("a plan with no live run gets a plan row, and the run section says no run is live", () => {
  const model = dashboardPaneModel([planFixture()])
  expect(model.header).toBe("makina: idle; no run is live; 1 plan.")
  expect(model.plans.rows).toEqual([
    "0001-add-widget (Add widget): Pending; run not started; progress 0/1 tasks",
  ])
  expect(model.plans.empty).toBeUndefined()
  expect(model.runs).toEqual({ rows: [], empty: "No run is live." })
})

test("a live run gets a run row with its state, progress and run time, and the header counts it", () => {
  const model = dashboardPaneModel([
    planFixture({ execution: "running", elapsedMs: 90_000 }),
    numberedPlan(2),
  ])
  expect(model.header).toBe("makina: 1 run live; 2 plans.")
  expect(model.runs.rows).toHaveLength(1)
  expect(model.runs.rows[0]).toBe(RUN_ROW)
  expect(model.runs.empty).toBeUndefined()
})

test("rows past the row cap are counted in the overflow line, not drawn", () => {
  const plans = Array.from({ length: MAX_PANE_ROWS + 1 }, (_, index) => numberedPlan(index + 1))
  const model = dashboardPaneModel(plans)
  expect(model.plans.rows).toHaveLength(MAX_PANE_ROWS)
  expect(model.plans.overflow).toBe(
    `1 plan not shown; /${SUMMARY_COMMAND_NAME} ${SUMMARY_ARGUMENT_HINT} lists them as text.`,
  )
})

test("every row is one bounded line, however long or multi-line its title is", () => {
  const title = `line one\nline "two" ${"x".repeat(LONG_TEXT_LENGTH)}`
  const model = dashboardPaneModel([planFixture({ title, execution: "running" })])
  const rows = [...model.plans.rows, ...model.runs.rows]
  expect(rows.length).toBeGreaterThan(0)
  for (const row of rows) {
    expect(row).not.toContain("\n")
    expect(row.length).toBeLessThanOrEqual(PANE_TEXT_CHARACTERS)
  }
})

test("the encoded model fits the bridge reply cap when the plan title is all quote characters JSON escapes", () => {
  const quotes = '"'.repeat(LONG_TEXT_LENGTH)
  const plans = Array.from({ length: QUOTED_PLAN_COUNT }, (_, index) =>
    numberedPlan(index + 1, { title: quotes, execution: "running", elapsedMs: 1000 }),
  )
  const encoded = encodePaneModel(dashboardPaneModel(plans))
  expect(encoded.length).toBeLessThanOrEqual(MAX_COMMAND_TEXT_CHARS)
  expect(parsePaneModel(encoded)?.plans.rows).toHaveLength(MAX_PANE_ROWS)
})

test("a lone surrogate in a plan title is made well formed, so the model still fits the bridge reply cap", () => {
  const lone = "\uD800".repeat(LONG_TEXT_LENGTH)
  const plans = Array.from({ length: QUOTED_PLAN_COUNT }, (_, index) =>
    numberedPlan(index + 1, { title: lone, execution: "running", elapsedMs: 1000 }),
  )
  const encoded = encodePaneModel(dashboardPaneModel(plans))
  expect(encoded.length).toBeLessThanOrEqual(MAX_COMMAND_TEXT_CHARS)
  // JSON escapes a lone surrogate as six characters, so an escape means the row was not made well formed.
  expect(encoded).not.toContain("\\ud800")
  const rows = parsePaneModel(encoded)?.plans.rows ?? []
  expect(rows).toHaveLength(MAX_PANE_ROWS)
  expect(rows.every((row) => row.isWellFormed())).toBe(true)
  expect(rows[0]).toContain("\uFFFD")
})

test("a pane model survives encoding and parsing unchanged", () => {
  const model = dashboardPaneModel([planFixture({ execution: "running", elapsedMs: 5000 })])
  expect(parsePaneModel(encodePaneModel(model))).toEqual(model)
})

test("a reply that is not a pane model is refused, whatever its shape", () => {
  const overlong = "y".repeat(PANE_TEXT_CHARACTERS + 1)
  const tooMany = Array.from({ length: MAX_PANE_ROWS + 1 }, () => "row")
  const refused = [
    "not json",
    "[]",
    JSON.stringify({ header: 1, plans: { rows: [] }, runs: { rows: [] } }),
    JSON.stringify({ header: "h", plans: { rows: [] } }),
    JSON.stringify({ header: "h", plans: { rows: tooMany }, runs: { rows: [] } }),
    JSON.stringify({ header: "h", plans: { rows: [overlong] }, runs: { rows: [] } }),
    JSON.stringify({ header: "h", plans: { rows: [] }, runs: { rows: [NOT_A_ROW] } }),
    JSON.stringify({ header: overlong, plans: { rows: [] }, runs: { rows: [] } }),
    JSON.stringify({ header: NOT_A_ROW, plans: { rows: [] }, runs: { rows: [] } }),
    JSON.stringify({ header: "h", plans: { rows: [], empty: overlong }, runs: { rows: [] } }),
    JSON.stringify({ header: "h", plans: { rows: [], empty: NOT_A_ROW }, runs: { rows: [] } }),
    JSON.stringify({ header: "h", plans: { rows: [], overflow: overlong }, runs: { rows: [] } }),
    JSON.stringify({ header: "h", plans: { rows: [], overflow: NOT_A_ROW }, runs: { rows: [] } }),
    JSON.stringify({ header: "h", plans: { rows: [] }, runs: { rows: [], empty: overlong } }),
    JSON.stringify({ header: "h", plans: { rows: [] }, runs: { rows: [], overflow: NOT_A_ROW } }),
  ]
  for (const text of refused) {
    expect(parsePaneModel(text)).toBeUndefined()
  }
})

test("the engine answers the pane argument with the encoded model of the checkout", () =>
  withStateHome("claude-dashboard-pane-engine-", async () => {
    const root = await repository(scratch)
    const model = parsePaneModel(
      textOf(await command(root, MOD_REQUEST_COMMAND_NAME, PANE_REQUEST_ARGUMENT)),
    )
    expect(model).toEqual({
      header: "makina: idle; no run is live; 0 plans.",
      plans: { rows: [], empty: "No Makina plans in this checkout yet." },
      runs: { rows: [], empty: "No run is live." },
    })
  }))

test(`an interactive /${SUMMARY_COMMAND_NAME} draws the dashboard pane and answers with its open line`, () =>
  withStateHome("claude-dashboard-pane-open-", async () => {
    const root = await repository(scratch)
    const planDir = planDirPath(root, PANE_PLAN_SLUG)
    await mkdir(planDir, { recursive: true })
    await writeFile(join(planDir, "STATUS.md"), `# Plan 0001 — ${PANE_PLAN_TITLE}\n`)
    const { hooks, fake } = await startSession(root, true)
    const opened: unknown[] = []
    fake.ctx.ui.open = (pane) => {
      opened.push(pane)
      return Promise.resolve({ isPlaced: true })
    }
    fake.ctx.ui.resolve = () => RECORDING_ELEMENTS
    const makina = commandRunHandler(hooks, SUMMARY_COMMAND_NAME)
    expect(await makina(fake.ctx, { args: "" })).toEqual({ text: "Makina dashboard pane is open." })
    expect(opened).toEqual([{ id: PANE_ID, title: PANE_TITLE }])
    expect(fake.toasts).toEqual([DASHBOARD_PANE_OPENED_TEXT])
    expect(DASHBOARD_PANE_OPENED_TEXT).toStartWith(`${PANE_TITLE} `)
    const draw = hooks.get("ui.render:Pane") as (
      ctx: typeof fake.ctx,
      e: { readonly surface: string; readonly component: string; readonly requestId: string },
      next: typeof passThrough,
    ) => Promise<unknown>
    const drawn = await draw(
      fake.ctx,
      { surface: "terminal", component: "Pane", requestId: PANE_ID },
      passThrough,
    )
    expect(drawnText(drawn)).toEqual([
      "makina: idle; no run is live; 1 plan.",
      "Plans",
      `${PANE_PLAN_SLUG} (${PANE_PLAN_TITLE}): —; run not started; progress —`,
      "Runs",
      "No run is live.",
    ])
    const other = { surface: "terminal", component: "Pane", requestId: "other-pane" }
    expect(await draw(fake.ctx, other, passThrough)).toBe(other)
    await (
      hooks.get("session.end") as (
        ctx: typeof fake.ctx,
        e: unknown,
        next: typeof passThrough,
      ) => Promise<unknown>
    )(fake.ctx, { reason: "test" }, passThrough)
  }))

test(`an interactive /${SUMMARY_COMMAND_NAME} whose pane is not placed answers with the text summary`, () =>
  withStateHome("claude-dashboard-pane-unplaced-", async () => {
    const root = await repository(scratch)
    const { hooks, fake } = await startSession(root, true)
    const opened: unknown[] = []
    fake.ctx.ui.open = (pane) => {
      opened.push(pane)
      return Promise.resolve({ isPlaced: false, reason: "narrow terminal" })
    }
    const reply = await commandRunHandler(hooks, SUMMARY_COMMAND_NAME)(fake.ctx, { args: "" })
    expect(opened).toHaveLength(1)
    expect(reply.text).toBe("No Makina plans in this checkout yet.")
    await (
      hooks.get("session.end") as (
        ctx: typeof fake.ctx,
        e: unknown,
        next: typeof passThrough,
      ) => Promise<unknown>
    )(fake.ctx, { reason: "test" }, passThrough)
  }))

test(`a /${SUMMARY_COMMAND_NAME} outside an interactive session, or with an argument, never opens the pane`, () =>
  withStateHome("claude-dashboard-pane-summary-", async () => {
    const root = await repository(scratch)
    const quiet = await startSession(root, false)
    const opened: unknown[] = []
    quiet.fake.ctx.ui.open = (pane) => {
      opened.push(pane)
      return Promise.resolve({ isPlaced: true })
    }
    const summary = await commandRunHandler(quiet.hooks, SUMMARY_COMMAND_NAME)(quiet.fake.ctx, {
      args: "",
    })
    expect(summary.text).toBe("No Makina plans in this checkout yet.")
    await (
      quiet.hooks.get("session.end") as (
        ctx: typeof quiet.fake.ctx,
        e: unknown,
        next: typeof passThrough,
      ) => Promise<unknown>
    )(quiet.fake.ctx, { reason: "test" }, passThrough)

    const interactive = await startSession(root, true)
    interactive.fake.ctx.ui.open = (pane) => {
      opened.push(pane)
      return Promise.resolve({ isPlaced: true })
    }
    const paged = await commandRunHandler(interactive.hooks, SUMMARY_COMMAND_NAME)(
      interactive.fake.ctx,
      { args: "2" },
    )
    expect(paged.text).not.toBe(DASHBOARD_PANE_OPENED_TEXT)
    expect(opened).toEqual([])
    await (
      interactive.hooks.get("session.end") as (
        ctx: typeof interactive.fake.ctx,
        e: unknown,
        next: typeof passThrough,
      ) => Promise<unknown>
    )(interactive.fake.ctx, { reason: "test" }, passThrough)
  }))

/** Status ticks a persistent pane failure runs through before the test checks its transcript lines. */
const PERSISTENT_FAILURE_TICKS = 10

/** Transcript lines after a repeated failure (its plain sentence is unchanged, so none is added), and after a success re-arms the next failure. */
const LINES_AFTER_REPEATED_FAILURE = 1
const LINES_AFTER_REARMED_FAILURE = 2

/** The MCP result an engine answer travels as: its JSON as the one text block. */
function mcpText(value: unknown): unknown {
  return { content: [{ type: "text", text: JSON.stringify(value) }] }
}

/** A mod context with a placed pane and a transcript that keeps its lines; the test sets the engine. */
function paneContext() {
  const { ctx } = modContext("/unused-plugin-root", () => Promise.reject(new Error("no engine")))
  const logs: string[] = []
  ctx.ui.log = (text: string) => {
    logs.push(text)
  }
  ctx.ui.panes = () => Promise.resolve([{ id: PANE_ID, isPlaced: true }])
  ctx.ui.resolve = () => RECORDING_ELEMENTS
  return { ctx, logs }
}

/** Draws the dashboard pane through its registered render hook. */
function drawPane(hooks: Map<string, unknown>, ctx: ModHookContext): Promise<unknown> {
  const draw = hooks.get("ui.render:Pane") as (
    ctx: ModHookContext,
    e: { readonly surface: string; readonly component: string; readonly requestId: string },
    next: typeof passThrough,
  ) => Promise<unknown>
  return draw(ctx, { surface: "terminal", component: "Pane", requestId: PANE_ID }, passThrough)
}

test("a pane whose engine read fails shows the unreadable line and logs only the generic line, never the request command", async () => {
  const hooks = captureMod()
  const { ctx, logs } = paneContext()
  ctx.mcp.call = () => Promise.reject(new Error("engine down"))
  await refreshOpenPane(ctx, new AbortController().signal)
  expect(drawnText(await drawPane(hooks, ctx))).toEqual([
    "makina: dashboard data could not be read",
  ])
  expect(logs).toEqual([`${PRODUCT_NAME}: the dashboard pane could not be refreshed`])
})

test("a pane the engine refuses shows the unreadable line, and its refusal names no internal command", async () => {
  const hooks = captureMod()
  const { ctx, logs } = paneContext()
  const refusal = `${commandLabel(MOD_REQUEST_COMMAND_NAME)} did not run: no Claude Code session id`
  ctx.mcp.call = () =>
    Promise.resolve(mcpText({ ok: false, reason: "command-failed", message: refusal }))
  await refreshOpenPane(ctx, new AbortController().signal)
  expect(drawnText(await drawPane(hooks, ctx))).toEqual([
    "makina: dashboard data could not be read",
  ])
  expect(logs).toEqual([
    `${PRODUCT_NAME}: the dashboard pane could not be refreshed: the dashboard request did not run: no Claude Code session id`,
  ])
  expect(logs.join("\n")).not.toContain(MOD_REQUEST_COMMAND_NAME)
})

test("a pane whose listing fails stops drawing the model it had, and shows the unreadable line", async () => {
  const hooks = captureMod()
  const { ctx } = paneContext()
  ctx.mcp.call = () =>
    Promise.resolve(
      mcpText({ ok: true, text: encodePaneModel(dashboardPaneModel([planFixture()])) }),
    )
  await refreshOpenPane(ctx, new AbortController().signal)
  expect(drawnText(await drawPane(hooks, ctx))).toEqual(DRAWN_ONE_PLAN_TEXT)
  ctx.ui.panes = () => Promise.reject(new Error("panes down"))
  await refreshOpenPane(ctx, new AbortController().signal)
  expect(drawnText(await drawPane(hooks, ctx))).toEqual([
    "makina: dashboard data could not be read",
  ])
})

/** The request the mod sends for each pane or band read, in the order a redraw makes them. */
function engineRequests(ctx: ModHookContext, replies: Record<string, unknown>) {
  const requests: string[] = []
  ctx.mcp.call = (_server: string, tool: string, args: Record<string, unknown>) => {
    if (tool !== BRIDGE_COMMAND_TOOL) {
      return Promise.reject(new Error(`unexpected tool ${tool}`))
    }
    const argument = String(args.args)
    requests.push(argument)
    return Promise.resolve(mcpText(replies[argument]))
  }
  return requests
}

test("a ui.refresh request re-reads the pane and the band once and invalidates the render hook once", async () => {
  const hooks = captureMod()
  const { ctx } = paneContext()
  let invalidations = 0
  ctx.ui.invalidate = () => {
    invalidations += 1
  }
  const requests = engineRequests(ctx, {
    [PANE_REQUEST_ARGUMENT]: {
      ok: true,
      text: encodePaneModel(dashboardPaneModel([planFixture()])),
    },
    [BAND_REQUEST_ARGUMENT]: { ok: true, text: "null" },
  })
  const outcome = await applyRequest(
    ctx,
    { id: "req-refresh", payload: { kind: "ui.refresh" } },
    new AbortController().signal,
  )
  expect(outcome).toEqual({ handledBy: MOD_HANDLER, outcome: "refresh-acknowledged" })
  expect(requests).toEqual([PANE_REQUEST_ARGUMENT, BAND_REQUEST_ARGUMENT])
  expect(invalidations).toBe(1)
  expect(drawnText(await drawPane(hooks, ctx))).toEqual(DRAWN_ONE_PLAN_TEXT)
})

test("a ui.refresh whose pane re-read is refused redraws the bounded unreadable line, and keeps the band's redraw", async () => {
  const hooks = captureMod()
  const { ctx } = paneContext()
  let invalidations = 0
  ctx.ui.invalidate = () => {
    invalidations += 1
  }
  const refusal = `${commandLabel(MOD_REQUEST_COMMAND_NAME)} did not run: no Claude Code session id`
  const requests = engineRequests(ctx, {
    [PANE_REQUEST_ARGUMENT]: { ok: false, reason: "command-failed", message: refusal },
    [BAND_REQUEST_ARGUMENT]: { ok: true, text: "null" },
  })
  await applyRequest(
    ctx,
    { id: "req-refused", payload: { kind: "ui.refresh" } },
    new AbortController().signal,
  )
  expect(requests).toEqual([PANE_REQUEST_ARGUMENT, BAND_REQUEST_ARGUMENT])
  expect(invalidations).toBe(1)
  expect(drawnText(await drawPane(hooks, ctx))).toEqual([
    "makina: dashboard data could not be read",
  ])
})

test("a persistent pane failure over many status ticks writes one transcript line, and a success re-arms it", async () => {
  const { signal } = new AbortController()
  const { ctx, logs } = paneContext()
  const healthy = mcpText({ ok: true, text: encodePaneModel(dashboardPaneModel([])) })
  ctx.mcp.call = () => Promise.resolve(healthy)
  await refreshOpenPane(ctx, signal)
  ctx.ui.panes = () => Promise.reject(new Error("panes down"))
  await forEachSequentially(Array.from({ length: PERSISTENT_FAILURE_TICKS }), () =>
    refreshOpenPane(ctx, signal),
  )
  expect(logs).toEqual([`${PRODUCT_NAME}: the dashboard pane could not be refreshed`])
  ctx.ui.panes = () => Promise.reject(new Error("panes gone"))
  await refreshOpenPane(ctx, signal)
  expect(logs).toHaveLength(LINES_AFTER_REPEATED_FAILURE)
  ctx.ui.panes = () => Promise.resolve([{ id: PANE_ID, isPlaced: true }])
  await refreshOpenPane(ctx, signal)
  ctx.ui.panes = () => Promise.reject(new Error("panes gone"))
  await refreshOpenPane(ctx, signal)
  expect(logs).toHaveLength(LINES_AFTER_REARMED_FAILURE)
  expect(logs.at(-1)).toBe(`${PRODUCT_NAME}: the dashboard pane could not be refreshed`)
})

/** The drawn run row of the numbered plan, which the draw tests build with the same overrides. */
function numberedRunRow(index: number): string {
  return `000${index}-plan; run running; progress 0/1 tasks`
}

/** The drawn plan row of the numbered plan, with the status and progress the draw tests give it. */
function numberedPlanRow(index: number): string {
  return `000${index}-plan (Plan ${index}): Pending; run running; progress 0/1 tasks`
}

test("the pane draws a live run's row under the runs heading", () => {
  const model = dashboardPaneModel([planFixture({ execution: "running" })])
  expect(drawnText(dashboardPaneTree(RECORDING_ELEMENTS, model))).toEqual([
    "makina: 1 run live; 1 plan.",
    "Plans",
    "0001-add-widget (Add widget): Pending; run running; progress 0/1 tasks",
    "Runs",
    "0001-add-widget; run running; progress 0/1 tasks",
  ])
})

test("a pane whose model has not loaded yet draws the loading line", () => {
  expect(drawnText(dashboardPaneTree(RECORDING_ELEMENTS, undefined))).toEqual([
    "Loading the Makina dashboard...",
  ])
})

test("an empty checkout draws the no-plans text and the no-run text under their headings", () => {
  const model = dashboardPaneModel([])
  expect(drawnText(dashboardPaneTree(RECORDING_ELEMENTS, model))).toEqual([
    "makina: idle; no run is live; 0 plans.",
    "Plans",
    "No Makina plans in this checkout yet.",
    "Runs",
    "No run is live.",
  ])
})

test("rows past the cap draw the overflow line under each section, after the rows shown", () => {
  const plans = Array.from({ length: MAX_PANE_ROWS + 1 }, (_, index) =>
    numberedPlan(index + 1, { execution: "running" }),
  )
  const model = dashboardPaneModel(plans)
  const shownPlans = Array.from({ length: MAX_PANE_ROWS }, (_, index) => numberedPlanRow(index + 1))
  const shownRuns = Array.from({ length: MAX_PANE_ROWS }, (_, index) => numberedRunRow(index + 1))
  const pointer = `/${SUMMARY_COMMAND_NAME} ${SUMMARY_ARGUMENT_HINT} lists them as text.`
  expect(drawnText(dashboardPaneTree(RECORDING_ELEMENTS, model))).toEqual([
    `makina: ${MAX_PANE_ROWS + 1} runs live; ${MAX_PANE_ROWS + 1} plans.`,
    "Plans",
    ...shownPlans,
    `1 plan not shown; ${pointer}`,
    "Runs",
    ...shownRuns,
    `1 run not shown; ${pointer}`,
  ])
})
