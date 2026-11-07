import { BRIDGE_COMMAND_TOOL } from "../src/claude/bridgeProtocol.ts"
import { dashboardPaneModel } from "../src/claude/dashboardPane.ts"
import { DASHBOARD_PANE_REGISTRY_NAME } from "../src/claude/modPaneRead.ts"
import type { ModHookContext, ModUiRender } from "../src/claude/modTypes.js"
import {
  encodePaneModel,
  PANE_ID,
  PANE_REQUEST_ARGUMENT,
  type PaneModel,
} from "../src/claude/paneModel.ts"
import { panePlansRequest, parsePanePlanPage } from "../src/claude/panePlanModel.ts"
import { panePlansReply, rememberPanePlans } from "../src/claude/panePlans.ts"
import type { DashboardPlan, DashboardTask } from "../src/dashboardTypes.ts"
import { registryKey } from "../src/hostRegistry.ts"
import { modContext, passThrough } from "./claudeBridgeHarness.ts"
import { answeringHello } from "./claudeMcpHarness.ts"
import { RECORDING_ELEMENTS } from "./claudeModUiHarness.ts"

/** The width of a plan number in {@link descendingPlans}. */
const PLAN_NUMBER_DIGITS = 4

/** A plan of the dashboard data with no run, overridable per test. */
export function planFixture(overrides: Partial<DashboardPlan> = {}): DashboardPlan {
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

/** A numbered plan fixture, so several plans keep distinct slugs. */
export function numberedPlan(index: number, overrides: Partial<DashboardPlan> = {}): DashboardPlan {
  return planFixture({ slug: `000${index}-plan`, title: `Plan ${index}`, ...overrides })
}

/** A task of the dashboard data, to do and with no run facts, overridable per test. */
export function dashboardTask(overrides: Partial<DashboardTask> = {}): DashboardTask {
  return {
    id: "T1",
    title: "Build the widget",
    status: "todo",
    dependsOn: [],
    filePath: "tasks/T1.md",
    ...overrides,
  }
}

/** `count` plans newest first, as the dashboard loads them, with fixed-width numbers. */
export function descendingPlans(
  count: number,
  overrides: Partial<DashboardPlan> = {},
): DashboardPlan[] {
  return Array.from({ length: count }, (_, index) => {
    const slug = `${String(count - index).padStart(PLAN_NUMBER_DIGITS, "0")}-plan`
    return planFixture({ slug, title: `Plan ${count - index}`, ...overrides })
  })
}

/** A pane model as its own reply carries it: the plan index with no rows. */
export function paneHead(model: PaneModel): PaneModel {
  return { ...model, plans: { ...model.plans, rows: [] } }
}

/** The pane model of `plan` as JSON with one field replaced, for the refusal tests. */
export function modelJsonWith(field: string, value: unknown, plan: DashboardPlan): string {
  const model = dashboardPaneModel([plan], { events: ["one event"] })
  return JSON.stringify({ ...paneHead(model), [field]: value })
}

/** The MCP result an engine answer travels as: its JSON as the one text block. */
export function mcpText(value: unknown): unknown {
  return { content: [{ type: "text", text: JSON.stringify(value) }] }
}

/** Forgets what the mod's pane holds, so a test's requests do not depend on another's digest. */
export function forgetPaneHolder(): void {
  const host = globalThis as typeof globalThis & Record<symbol, unknown>
  delete host[registryKey(DASHBOARD_PANE_REGISTRY_NAME)]
}

/**
 * A mod context with a placed pane; `logs` keeps its debug lines and `transcript` its transcript
 * lines. The test sets the engine.
 */
export function paneContext() {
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
export function drawPane(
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

/** The request the mod sends for each pane or band read, in the order a redraw makes them. */
export function engineRequests(ctx: ModHookContext, replies: Record<string, unknown>) {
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

/** What the engine answers for `model`: its head, then each page the real page reply serves. */
export function paneReplies(model: PaneModel): Record<string, unknown> {
  rememberPanePlans(model.plans)
  const replies: Record<string, unknown> = {
    [PANE_REQUEST_ARGUMENT]: { ok: true, text: encodePaneModel(model) },
  }
  const { digest, total } = model.plans
  let start = 0
  while (start < total) {
    const args = panePlansRequest(digest, start)
    const text = panePlansReply(args)
    replies[args] = { ok: true, text }
    start += parsePanePlanPage(text ?? "")?.rows.length ?? total
  }
  return replies
}
