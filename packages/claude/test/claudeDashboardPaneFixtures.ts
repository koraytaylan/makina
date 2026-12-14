import type { DashboardPlan, DashboardTask } from "@makina/core/dashboardTypes.ts"
import { registryKey } from "@makina/core/hostRegistry.ts"
import { BRIDGE_COMMAND_CALL } from "../src/bridgeProtocol.ts"
import { MOD_REQUEST_COMMAND_NAME } from "../src/commandCatalog.ts"
import { runHostCommand } from "../src/commands.ts"
import { dashboardPaneModel } from "../src/dashboardPane.ts"
import type { PaneShown } from "../src/dashboardPaneView.tsx"
import { PANE_DETAIL_TABS_REGISTRY_NAME, selectPaneTab } from "../src/modPaneLog.ts"
import { NO_HELD_NOW, readNow } from "../src/modPaneNow.ts"
import { DASHBOARD_PANE_REGISTRY_NAME } from "../src/modPaneRead.ts"
import type { CommandOutcome } from "../src/modSupport.ts"
import type { ModHookContext, ModUiRender } from "../src/modTypes.js"
import { PANE_PLANS_TAB, type PaneDetail } from "../src/paneDetailView.tsx"
import { PANE_DIGEST_CHARACTERS } from "../src/paneFields.ts"
import {
  encodePaneModel,
  PANE_ID,
  PANE_REQUEST_ARGUMENT,
  type PaneModel,
  parsePaneModel,
} from "../src/paneModel.ts"
import { paneNowReply, rememberPaneNow } from "../src/paneNow.ts"
import { assemblePaneNow, type PaneNow } from "../src/paneNowAssemble.ts"
import {
  type PaneNowFragment,
  type PaneNowHead,
  paneNowRequest,
  parsePaneNowPage,
} from "../src/paneNowModel.ts"
import { panePlansRequest, parsePanePlanPage } from "../src/panePlanModel.ts"
import { panePlansReply, rememberPanePlans } from "../src/panePlans.ts"
import { progressBandHolder } from "../src/progressBandHook.ts"
import { modContext, passThrough, reasonOf, textOf } from "./claudeBridgeHarness.ts"
import { fakeEngine } from "./claudeFakeEngine.ts"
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

/** The head of an idle Now view over `plans` plans, which no fragment follows. */
export function idleNowHead(plans = 0): PaneNowHead {
  return {
    state: "idle",
    moreBlocks: 0,
    hint: "",
    counts: { plans },
    watch: { kind: "off", text: "" },
    idle: { headline: "Nothing is running.", lines: [] },
    failures: [],
    opens: [],
    queue: { title: "", more: 0 },
    total: 0,
    digest: String(plans).padStart(PANE_DIGEST_CHARACTERS, "0"),
  }
}

/** The head of an idle Now view over no plans. */
export const IDLE_NOW_HEAD: PaneNowHead = idleNowHead()

/** The pane model of `plans` over an idle Now view that counts them. */
export function paneModelOf(plans: readonly DashboardPlan[]): PaneModel {
  return dashboardPaneModel(plans, idleNowHead(plans.length))
}

/** What the pane holds for `model`: its plan index and its idle Now view, assembled as the mod does. */
export function shownOf(model: PaneModel): PaneShown {
  const now = assemblePaneNow(model.now, [])
  if (now === undefined) {
    throw new Error("the head of an idle Now view must assemble")
  }
  return { now, plans: model.plans }
}

/** What the pane holds for the Now view `now` and no plans. */
export function shownOver(now: PaneNow): PaneShown {
  return { now, plans: paneModelOf([]).plans }
}

/** The pane's detail state with the Plans tab active and no detail open. */
export function plansTab(): PaneDetail {
  return { tabs: [], active: PANE_PLANS_TAB, onSelect: () => undefined, onClose: () => undefined }
}

/** The pane model of `plan` as JSON with one field replaced, for the refusal tests. */
export function modelJsonWith(field: string, value: unknown, plan: DashboardPlan): string {
  const model = dashboardPaneModel([plan], IDLE_NOW_HEAD)
  return JSON.stringify({ ...paneHead(model), [field]: value })
}

/**
 * The Now view the engine serves for `root` as the mod reads it: the pane model's head, then each page of
 * its fragments through the request command, put together as the mod does. A refusal fails the test.
 */
export async function engineNow(root: string): Promise<PaneNow> {
  const request = async (args: string): Promise<CommandOutcome> => {
    const reply = await runHostCommand({ projectDir: root }, MOD_REQUEST_COMMAND_NAME, args)
    if (reply.ok) {
      return { ok: true, text: textOf(reply) }
    }
    return { ok: false, text: reasonOf(reply) }
  }
  const model = parsePaneModel(
    textOf(
      await runHostCommand({ projectDir: root }, MOD_REQUEST_COMMAND_NAME, PANE_REQUEST_ARGUMENT),
    ),
  )
  if (model === undefined) {
    throw new Error("the engine's pane reply is not a pane model")
  }
  const read = await readNow(request, model.now, NO_HELD_NOW)
  if (typeof read === "string" || read.now === undefined) {
    throw new Error(`the Now view could not be read: ${String(read)}`)
  }
  return read.now
}

/** The MCP result an engine answer travels as: its JSON as the one text block. */
export function mcpText(value: unknown): unknown {
  return { content: [{ type: "text", text: JSON.stringify(value) }] }
}

/**
 * Forgets what the mod's pane holds and the tab it shows, so a test's requests and drawing do not
 * depend on another's digest, open detail or selected tab.
 */
export function forgetPaneHolder(): void {
  const host = globalThis as typeof globalThis & Record<symbol, unknown>
  delete host[registryKey(DASHBOARD_PANE_REGISTRY_NAME)]
  delete host[registryKey(PANE_DETAIL_TABS_REGISTRY_NAME)]
  progressBandHolder().paneShown = undefined
}

/** Puts the pane on its Plans tab, with no detail open and none of the logs it held. */
export function showPlansTab(): void {
  forgetPaneHolder()
  selectPaneTab(PANE_PLANS_TAB)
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
  ctx.http.fetch = fakeEngine(({ name, body }) => {
    if (name !== BRIDGE_COMMAND_CALL) {
      throw new Error(`unexpected call ${name}`)
    }
    const argument = String(body.args)
    requests.push(argument)
    return replies[argument]
  }).services.http.fetch
  return requests
}

/**
 * What the engine answers for `model`: its head, then each page the real page replies serve, of the
 * plan rows and of the Now view's `fragments` (those the model's Now head names).
 */
export function paneReplies(
  model: PaneModel,
  fragments: readonly PaneNowFragment[] = [],
): Record<string, unknown> {
  rememberPanePlans(model.plans)
  rememberPaneNow({ head: model.now, fragments: [...fragments] })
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
  start = 0
  while (start < fragments.length) {
    const args = paneNowRequest(model.now.digest, start)
    const text = paneNowReply(args)
    replies[args] = { ok: true, text }
    start += parsePaneNowPage(text ?? "")?.fragments.length ?? fragments.length
  }
  return replies
}
