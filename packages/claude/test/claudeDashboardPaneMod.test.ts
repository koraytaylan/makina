import { beforeEach, expect, test } from "bun:test"
import { forEachSequentially } from "@makina/core/sequential.ts"
import { commandLabel, MOD_REQUEST_COMMAND_NAME } from "../src/commandCatalog.ts"
import { dashboardPaneModel } from "../src/dashboardPane.ts"
import {
  openPlanDetailPress,
  openTaskAgent,
  openTaskDetailPress,
  refreshOpenPane,
  selectTabPress,
} from "../src/modPane.ts"
import { paneLogState } from "../src/modPaneLog.ts"
import { PANE_UNREADABLE_TEXT } from "../src/modPaneRead.ts"
import type { PaneDetailTask } from "../src/paneDetailTask.ts"
import { encodePaneModel, PANE_ID, PANE_REQUEST_ARGUMENT } from "../src/paneModel.ts"
import { panePlanDocRequest } from "../src/panePlanDocModel.ts"
import { encodePaneLogPage, paneLogRequest } from "../src/paneTaskLogModel.ts"
import { captureMod } from "./claudeBridgeHarness.ts"
import {
  drawPane,
  engineRequests,
  forgetPaneHolder,
  IDLE_NOW_HEAD,
  idleNowHead,
  paneContext,
  paneReplies,
  planFixture,
} from "./claudeDashboardPaneFixtures.ts"
import { fakeEngine } from "./claudeFakeEngine.ts"
import { drawnText } from "./claudeModUiHarness.ts"

/** What the pane draws for one plan with no live run: the header, the tabs and the idle view. */
const DRAWN_ONE_PLAN_TEXT = ["⬢ Makina", "○ idle", " Now ", " Plans 1 ", "Nothing is running."]

/** Status ticks a persistent pane failure runs through before the test checks its transcript lines. */
const PERSISTENT_FAILURE_TICKS = 10

/** Debug lines after a repeated failure (its plain sentence is unchanged, so none is added), and after a success re-arms the next failure. */
const LINES_AFTER_REPEATED_FAILURE = 1
const LINES_AFTER_REARMED_FAILURE = 2

beforeEach(forgetPaneHolder)

test("a pane whose engine read fails shows the unreadable line and logs only the generic line to debug, never the request command", async () => {
  const hooks = captureMod()
  const { ctx, logs, transcript } = paneContext()
  ctx.http.fetch = fakeEngine(() => {
    throw new Error("engine down")
  }).services.http.fetch
  await refreshOpenPane(ctx, new AbortController().signal)
  expect(drawnText(await drawPane(hooks, ctx))).toEqual([PANE_UNREADABLE_TEXT])
  expect(logs).toEqual(["the dashboard pane could not be refreshed"])
  expect(transcript).toEqual([])
})

test("a pane the engine refuses shows the unreadable line, and its refusal names no internal command", async () => {
  const hooks = captureMod()
  const { ctx, logs } = paneContext()
  const refusal = `${commandLabel(MOD_REQUEST_COMMAND_NAME)} did not run: no Claude Code session id`
  ctx.http.fetch = fakeEngine(() => ({
    ok: false,
    reason: "command-failed",
    message: refusal,
  })).services.http.fetch
  await refreshOpenPane(ctx, new AbortController().signal)
  expect(drawnText(await drawPane(hooks, ctx))).toEqual([
    "makina: dashboard data could not be read (the dashboard request did not run: no Claude Code session id). It is read again at the next update; if it stays, reconnect the makina server with /mcp.",
  ])
  expect(logs).toEqual([
    "the dashboard pane could not be refreshed: the dashboard request did not run: no Claude Code session id",
  ])
  expect(logs.join("\n")).not.toContain(MOD_REQUEST_COMMAND_NAME)
})

test("a pane whose listing fails stops drawing the model it had, and shows the unreadable line", async () => {
  const hooks = captureMod()
  const { ctx } = paneContext()
  engineRequests(ctx, paneReplies(dashboardPaneModel([planFixture()], idleNowHead(1))))
  await refreshOpenPane(ctx, new AbortController().signal)
  expect(drawnText(await drawPane(hooks, ctx))).toEqual(DRAWN_ONE_PLAN_TEXT)
  ctx.ui.panes = () => Promise.reject(new Error("panes down"))
  await refreshOpenPane(ctx, new AbortController().signal)
  expect(drawnText(await drawPane(hooks, ctx))).toEqual([PANE_UNREADABLE_TEXT])
})

test("a persistent pane failure over many refresh ticks writes one debug line and no transcript line, and a success re-arms it", async () => {
  const { signal } = new AbortController()
  const { ctx, logs, transcript } = paneContext()
  const healthy = { ok: true, text: encodePaneModel(dashboardPaneModel([], IDLE_NOW_HEAD)) }
  ctx.http.fetch = fakeEngine(() => healthy).services.http.fetch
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

/** A running task's detail with an agent to open. */
const PRESSED_TASK: PaneDetailTask = {
  plan: "0001-a",
  task: "T1",
  glyph: "●",
  color: "suggestion",
  title: "01 Add it",
  meta: "develop",
  agentId: "agent-1",
}

test("a press puts the task's agent in the main view", async () => {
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

test("a press the host denies, or that fails, is a toast naming the task", async () => {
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

const DIGEST_HEX_LENGTH = 64

test("selectTabPress refreshes an already-loaded task tab without triggering a full pane reload", async () => {
  const { ctx } = paneContext()
  const model = dashboardPaneModel([], IDLE_NOW_HEAD)
  const logArgs = paneLogRequest({ plan: "0001-add-it", task: "T1", start: 0 })
  const calls = engineRequests(ctx, {
    ...paneReplies(model),
    [logArgs]: {
      ok: true,
      text: encodePaneLogPage({
        digest: "a".repeat(DIGEST_HEX_LENGTH),
        total: 1,
        start: 0,
        lines: [{ kind: "stage", text: "develop" }],
      }),
    },
  })
  await refreshOpenPane(ctx, new AbortController().signal)
  openTaskDetailPress(ctx, { plan: "0001-add-it", task: "T1" })
  await Bun.sleep(0)
  calls.length = 0
  selectTabPress(ctx, JSON.stringify(["0001-add-it", "T1"]))
  await Bun.sleep(0)
  expect(calls.some((args) => args.includes("--pane-log"))).toBe(true)
  expect(calls).not.toContain(PANE_REQUEST_ARGUMENT)
  expect(paneLogState().logs.has(JSON.stringify(["0001-add-it", "T1"]))).toBe(true)
})

test("opening a task detail tab when the pane is already held reads only the detail log without refetching the pane", async () => {
  const { ctx } = paneContext()
  const model = dashboardPaneModel([], IDLE_NOW_HEAD)
  const logArgs = paneLogRequest({ plan: "0001-add-it", task: "T1", start: 0 })
  const calls = engineRequests(ctx, {
    ...paneReplies(model),
    [logArgs]: {
      ok: true,
      text: encodePaneLogPage({
        digest: "a".repeat(DIGEST_HEX_LENGTH),
        total: 1,
        start: 0,
        lines: [{ kind: "stage", text: "develop" }],
      }),
    },
  })
  await refreshOpenPane(ctx, new AbortController().signal)
  calls.length = 0
  openTaskDetailPress(ctx, { plan: "0001-add-it", task: "T1" })
  await Bun.sleep(0)
  expect(calls).toEqual([logArgs])
  forgetPaneHolder()
})

test("selectTabPress refreshes a plan detail tab whose held entry is an error string", async () => {
  const { ctx } = paneContext()
  const model = dashboardPaneModel([], IDLE_NOW_HEAD)
  const planArgs = panePlanDocRequest({ plan: "0001-add-it", start: 0 })
  const calls = engineRequests(ctx, {
    ...paneReplies(model),
    [planArgs]: { ok: false, text: "temporary error" },
  })
  await refreshOpenPane(ctx, new AbortController().signal)
  openPlanDetailPress(ctx, "0001-add-it")
  await Bun.sleep(0)
  calls.length = 0
  selectTabPress(ctx, JSON.stringify(["0001-add-it"]))
  await Bun.sleep(0)
  expect(calls).toEqual([planArgs])
  forgetPaneHolder()
})
