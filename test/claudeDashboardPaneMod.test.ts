import { beforeEach, expect, test as it } from "bun:test"
import { commandLabel, MOD_REQUEST_COMMAND_NAME } from "../src/claude/commandCatalog.ts"
import { dashboardPaneModel } from "../src/claude/dashboardPane.ts"
import { FOOTER_TEXT } from "../src/claude/dashboardPaneView.tsx"

import { openTaskAgent, refreshOpenPane } from "../src/claude/modPane.ts"

import { encodePaneModel, PANE_ID } from "../src/claude/paneModel.ts"
import { forEachSequentially } from "../src/sequential.ts"
import { captureMod } from "./claudeBridgeHarness.ts"
import {
  drawPane,
  engineRequests,
  forgetPaneHolder,
  mcpText,
  paneContext,
  paneReplies,
  planFixture,
} from "./claudeDashboardPaneFixtures.ts"
import { answeringHello } from "./claudeMcpHarness.ts"
import { drawnText } from "./claudeModUiHarness.ts"

/** What the pane draws for one plan with no live run: the idle header and summary line, the plan section and its table row, and the footer. */
const DRAWN_ONE_PLAN_TEXT = [
  "⬢ Makina",
  "○ idle",
  "idle; no run is live; 1 plan.",
  "PLANS ",
  "1",
  "○ ",
  "0001-add-widget",
  " Add widget",
  "Pending",
  "  0/1 tasks",
  FOOTER_TEXT,
]

/** Status ticks a persistent pane failure runs through before the test checks its transcript lines. */
const PERSISTENT_FAILURE_TICKS = 10

/** Debug lines after a repeated failure (its plain sentence is unchanged, so none is added), and after a success re-arms the next failure. */
const LINES_AFTER_REPEATED_FAILURE = 1
const LINES_AFTER_REARMED_FAILURE = 2

beforeEach(forgetPaneHolder)

it("a pane whose engine read fails shows the unreadable line and logs only the generic line to debug, never the request command", async () => {
  const hooks = captureMod()
  const { ctx, logs, transcript } = paneContext()
  ctx.mcp.call = answeringHello(() => Promise.reject(new Error("engine down")))
  await refreshOpenPane(ctx, new AbortController().signal)
  expect(drawnText(await drawPane(hooks, ctx))).toEqual([
    "makina: dashboard data could not be read",
  ])
  expect(logs).toEqual(["the dashboard pane could not be refreshed"])
  expect(transcript).toEqual([])
})

it("a pane the engine refuses shows the unreadable line, and its refusal names no internal command", async () => {
  const hooks = captureMod()
  const { ctx, logs } = paneContext()
  const refusal = `${commandLabel(MOD_REQUEST_COMMAND_NAME)} did not run: no Claude Code session id`
  ctx.mcp.call = answeringHello(() =>
    Promise.resolve(mcpText({ ok: false, reason: "command-failed", message: refusal })),
  )
  await refreshOpenPane(ctx, new AbortController().signal)
  expect(drawnText(await drawPane(hooks, ctx))).toEqual([
    "makina: dashboard data could not be read",
  ])
  expect(logs).toEqual([
    "the dashboard pane could not be refreshed: the dashboard request did not run: no Claude Code session id",
  ])
  expect(logs.join("\n")).not.toContain(MOD_REQUEST_COMMAND_NAME)
})

it("a pane whose listing fails stops drawing the model it had, and shows the unreadable line", async () => {
  const hooks = captureMod()
  const { ctx } = paneContext()
  engineRequests(ctx, paneReplies(dashboardPaneModel([planFixture()])))
  await refreshOpenPane(ctx, new AbortController().signal)
  expect(drawnText(await drawPane(hooks, ctx))).toEqual(DRAWN_ONE_PLAN_TEXT)
  ctx.ui.panes = () => Promise.reject(new Error("panes down"))
  await refreshOpenPane(ctx, new AbortController().signal)
  expect(drawnText(await drawPane(hooks, ctx))).toEqual([
    "makina: dashboard data could not be read",
  ])
})

it("a persistent pane failure over many refresh ticks writes one debug line and no transcript line, and a success re-arms it", async () => {
  const { signal } = new AbortController()
  const { ctx, logs, transcript } = paneContext()
  const healthy = mcpText({ ok: true, text: encodePaneModel(dashboardPaneModel([])) })
  ctx.mcp.call = answeringHello(() => Promise.resolve(healthy))
  await refreshOpenPane(ctx, signal)
  ctx.ui.panes = () => Promise.reject(new Error("panes down"))
  await forEachSequentially(Array.from({ length: PERSISTENT_FAILURE_TICKS }), () =>
    refreshOpenPane(ctx, signal),
  )
  expect(logs).toEqual(["the dashboard pane could not be refreshed"])
  ctx.ui.panes = () => Promise.reject(new Error("panes gone"))
  await refreshOpenPane(ctx, signal)
  expect(logs).toHaveLength(LINES_AFTER_REPEATED_FAILURE)
  ctx.ui.panes = () => Promise.resolve([{ id: PANE_ID, isPlaced: true }])
  await refreshOpenPane(ctx, signal)
  ctx.ui.panes = () => Promise.reject(new Error("panes gone"))
  await refreshOpenPane(ctx, signal)
  expect(logs).toHaveLength(LINES_AFTER_REARMED_FAILURE)
  expect(logs.at(-1)).toBe("the dashboard pane could not be refreshed")
  expect(transcript).toEqual([])
})

/** The body widths the layout test draws at, and the bar cells each leaves beside the counter "0/1" and "0%". */
const _BODY_COLUMNS = 40
const _BAR_CELLS_AT_BODY = 32
const _BAR_CELLS_AT_DEFAULT = 52

/** A drawn line that is only empty bar cells. */
const EMPTY_BAR_LINE = /^░+$/u

/** The empty bar run of a drawn pane: its one string of empty cells. */
function _emptyBar(drawn: string[]): string | undefined {
  return drawn.find((line) => EMPTY_BAR_LINE.test(line))
}

/** A running task with an agent to open. */
const PRESSED_TASK = {
  status: "in_progress",
  id: "T1",
  title: "Add it",
  agentId: "agent-1",
} as const

it("a press puts the task's agent in the main view", async () => {
  const { ctx } = paneContext()
  const asked: unknown[] = []
  ctx.ui.view = (view) => {
    asked.push(view)
    return Promise.resolve({})
  }
  openTaskAgent(ctx, PRESSED_TASK)
  await Bun.sleep(0)
  expect(asked).toEqual([{ agentId: "agent-1" }])
})

it("a press the host denies, or that fails, is a toast naming the task", async () => {
  const { ctx } = paneContext()
  const toasts: string[] = []
  ctx.ui.toast = (text) => toasts.push(text)
  ctx.ui.view = () => Promise.resolve({ deny: "no agent holds the id" })
  openTaskAgent(ctx, PRESSED_TASK)
  await Bun.sleep(0)
  ctx.ui.view = () => Promise.reject(new Error("the session draws none"))
  openTaskAgent(ctx, PRESSED_TASK)
  await Bun.sleep(0)
  expect(toasts).toHaveLength(2)
  expect(toasts[0]).toContain("task T1")
  expect(toasts[0]).toContain("no agent holds the id")
  expect(toasts[1]).toContain("task T1 did not open")
})
