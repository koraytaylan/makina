import { expect, test } from "bun:test"
import { BAND_REQUEST_ARGUMENT } from "../src/claude/bandModel.ts"
import { BRIDGE_COMMAND_TOOL } from "../src/claude/bridgeProtocol.ts"
import { commandLabel, MOD_REQUEST_COMMAND_NAME } from "../src/claude/commandCatalog.ts"
import { dashboardPaneModel } from "../src/claude/dashboardPane.ts"
import { FOOTER_TEXT } from "../src/claude/dashboardPaneView.tsx"
import { applyRequest, MOD_HANDLER } from "../src/claude/modBridge.ts"
import { openTaskAgent, refreshOpenPane } from "../src/claude/modPane.ts"
import { refreshTick } from "../src/claude/modStatus.ts"
import type { ModHookContext, ModUiRender } from "../src/claude/modTypes.js"
import { SPINNER } from "../src/claude/paneDraw.ts"
import { encodePaneModel, PANE_ID, PANE_REQUEST_ARGUMENT } from "../src/claude/paneModel.ts"
import { forEachSequentially } from "../src/sequential.ts"
import { captureMod, modContext, passThrough } from "./claudeBridgeHarness.ts"
import { dashboardTask, planFixture } from "./claudeDashboardPaneFixtures.ts"
import { answeringHello } from "./claudeMcpHarness.ts"
import { drawnText, RECORDING_ELEMENTS } from "./claudeModUiHarness.ts"

/** What the pane draws for one plan with no live run: the idle header and summary line, the plan section and its row, and the footer. */
const DRAWN_ONE_PLAN_TEXT = [
  "⬢ Makina",
  "○ idle",
  "idle; no run is live; 1 plan.",
  "PLANS ",
  "1",
  "· 0001-add-widget (Add widget): Pending; run not started; progress 0/1 tasks",
  FOOTER_TEXT,
]

/** Status ticks a persistent pane failure runs through before the test checks its transcript lines. */
const PERSISTENT_FAILURE_TICKS = 10

/** Debug lines after a repeated failure (its plain sentence is unchanged, so none is added), and after a success re-arms the next failure. */
const LINES_AFTER_REPEATED_FAILURE = 1
const LINES_AFTER_REARMED_FAILURE = 2

/** The MCP result an engine answer travels as: its JSON as the one text block. */
function mcpText(value: unknown): unknown {
  return { content: [{ type: "text", text: JSON.stringify(value) }] }
}

/**
 * A mod context with a placed pane; `logs` keeps its debug lines and `transcript` its transcript
 * lines. The test sets the engine.
 */
function paneContext() {
  const { ctx } = modContext("/unused-plugin-root", () => Promise.reject(new Error("no engine")))
  const logs: string[] = []
  const transcript: string[] = []
  ctx.ui.log = (text, options) => {
    if (options.to === "debug") {
      logs.push(text)
    } else {
      transcript.push(text)
    }
  }
  ctx.ui.panes = () => Promise.resolve([{ id: PANE_ID, isPlaced: true }])
  ctx.ui.resolve = () => RECORDING_ELEMENTS
  return { ctx, logs, transcript }
}

/** Draws the dashboard pane through its registered render hook, with the render input's props when given. */
function drawPane(
  hooks: Map<string, unknown>,
  ctx: ModHookContext,
  props?: Record<string, unknown>,
): Promise<unknown> {
  const draw = hooks.get("ui.render:Pane") as (
    ctx: ModHookContext,
    e: ModUiRender,
    next: typeof passThrough,
  ) => Promise<unknown>
  return draw(
    ctx,
    { surface: "terminal", component: "Pane", requestId: PANE_ID, props },
    passThrough,
  )
}

test("a pane whose engine read fails shows the unreadable line and logs only the generic line to debug, never the request command", async () => {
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

test("a pane the engine refuses shows the unreadable line, and its refusal names no internal command", async () => {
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

test("a pane whose listing fails stops drawing the model it had, and shows the unreadable line", async () => {
  const hooks = captureMod()
  const { ctx } = paneContext()
  ctx.mcp.call = answeringHello(() =>
    Promise.resolve(
      mcpText({ ok: true, text: encodePaneModel(dashboardPaneModel([planFixture()])) }),
    ),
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
  ctx.mcp.call = answeringHello((_server, tool, args) => {
    if (tool !== BRIDGE_COMMAND_TOOL) {
      return Promise.reject(new Error(`unexpected tool ${tool}`))
    }
    const argument = String(args.args)
    requests.push(argument)
    return Promise.resolve(mcpText(replies[argument]))
  })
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

test("a persistent pane failure over many refresh ticks writes one debug line and no transcript line, and a success re-arms it", async () => {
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
const BODY_COLUMNS = 40
const BAR_CELLS_AT_BODY = 32
const BAR_CELLS_AT_DEFAULT = 52

/** A drawn line that is only empty bar cells. */
const EMPTY_BAR_LINE = /^░+$/u

/** The empty bar run of a drawn pane: its one string of empty cells. */
function emptyBar(drawn: string[]): string | undefined {
  return drawn.find((line) => EMPTY_BAR_LINE.test(line))
}

test("each refresh tick moves an active pane's spinner one frame, and the hook lays the pane out at the body's width", async () => {
  const hooks = captureMod()
  const { ctx } = paneContext()
  const running = planFixture({ execution: "running", tasks: [dashboardTask()] })
  engineRequests(ctx, {
    [PANE_REQUEST_ARGUMENT]: { ok: true, text: encodePaneModel(dashboardPaneModel([running])) },
    [BAND_REQUEST_ARGUMENT]: { ok: true, text: "null" },
  })
  const { signal } = new AbortController()
  await refreshTick(ctx, signal)
  const [, before] = drawnText(await drawPane(hooks, ctx))
  await refreshTick(ctx, signal)
  const [, after] = drawnText(await drawPane(hooks, ctx))
  const frame = SPINNER.findIndex((spin) => before === `${spin} running`)
  expect(frame).toBeGreaterThanOrEqual(0)
  expect(after).toBe(`${SPINNER[(frame + 1) % SPINNER.length]} running`)
  expect(emptyBar(drawnText(await drawPane(hooks, ctx, { bodyColumns: BODY_COLUMNS })))).toBe(
    "░".repeat(BAR_CELLS_AT_BODY),
  )
  const unsized = await Promise.all(
    [undefined, { bodyColumns: "wide" }, { bodyColumns: Number.NaN }].map((props) =>
      drawPane(hooks, ctx, props),
    ),
  )
  expect(unsized.map((drawn) => emptyBar(drawnText(drawn)))).toEqual(
    Array.from({ length: unsized.length }, () => "░".repeat(BAR_CELLS_AT_DEFAULT)),
  )
})

/** A running task with an agent to open. */
const PRESSED_TASK = {
  status: "in_progress",
  id: "T1",
  title: "Add it",
  agentId: "agent-1",
} as const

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
