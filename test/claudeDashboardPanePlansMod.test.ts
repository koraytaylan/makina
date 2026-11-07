/** How the mod reads the plan rows page by page, holds them and fails closed. */
import { beforeEach, expect, test } from "bun:test"
import { commandLabel, MOD_REQUEST_COMMAND_NAME } from "../src/claude/commandCatalog.ts"
import { dashboardPaneModel } from "../src/claude/dashboardPane.ts"
import { refreshOpenPane } from "../src/claude/modPane.ts"
import { PANE_UNREADABLE_TEXT } from "../src/claude/modPaneRead.ts"
import { PANE_DIGEST_CHARACTERS } from "../src/claude/paneFields.ts"
import { PANE_REQUEST_ARGUMENT } from "../src/claude/paneModel.ts"
import { encodePanePlanPage, panePlansRequest } from "../src/claude/panePlanModel.ts"
import { PLANS_LOADING_TEXT } from "../src/claude/panePlansView.tsx"
import { forEachSequentially } from "../src/sequential.ts"
import { captureMod } from "./claudeBridgeHarness.ts"
import {
  descendingPlans,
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

/** Plans whose rows take several replies, with titles long enough to fill them quickly. */
const PAGED_PLANS = 40
const LONG_TITLE_CHARACTERS = 150
/** The digest of a list the engine no longer holds. */
const OTHER_DIGEST = "f".repeat(PANE_DIGEST_CHARACTERS)
/** Refresh ticks a persistent page failure runs through. */
const FAILING_TICKS = 3

beforeEach(forgetPaneHolder)

/** A model of `count` plans with long titles, so its rows take several pages. */
function pagedModel(count = PAGED_PLANS) {
  const title = "t".repeat(LONG_TITLE_CHARACTERS)
  return dashboardPaneModel(descendingPlans(count).map((plan) => ({ ...plan, title })))
}

/** The slugs a drawn pane lists. */
async function drawnSlugs(hooks: Map<string, unknown>, ctx: Parameters<typeof drawPane>[1]) {
  return drawnText(await drawPane(hooks, ctx)).filter((text) => text.endsWith("-plan"))
}

const REFRESH = new AbortController().signal

test("rows past one reply are read page by page and drawn whole, newest first", async () => {
  const hooks = captureMod()
  const { ctx } = paneContext()
  const model = pagedModel()
  const requests = engineRequests(ctx, paneReplies(model))
  await refreshOpenPane(ctx, REFRESH)
  expect(requests[0]).toBe(PANE_REQUEST_ARGUMENT)
  expect(requests.length).toBeGreaterThan(2)
  expect(await drawnSlugs(hooks, ctx)).toEqual(model.plans.rows.map((row) => row.slug))
})

test("a head whose digest the mod holds costs no page request and keeps the rows", async () => {
  const hooks = captureMod()
  const { ctx } = paneContext()
  const model = pagedModel()
  const requests = engineRequests(ctx, paneReplies(model))
  await refreshOpenPane(ctx, REFRESH)
  requests.length = 0
  await refreshOpenPane(ctx, REFRESH)
  expect(requests).toEqual([PANE_REQUEST_ARGUMENT])
  expect(await drawnSlugs(hooks, ctx)).toHaveLength(PAGED_PLANS)
})

test("a changed digest reads the new rows from the start", async () => {
  const hooks = captureMod()
  const { ctx } = paneContext()
  engineRequests(ctx, paneReplies(dashboardPaneModel(descendingPlans(1))))
  await refreshOpenPane(ctx, REFRESH)
  const newer = dashboardPaneModel(descendingPlans(2))
  const requests = engineRequests(ctx, paneReplies(newer))
  await refreshOpenPane(ctx, REFRESH)
  expect(requests).toEqual([PANE_REQUEST_ARGUMENT, panePlansRequest(newer.plans.digest, 0)])
  expect(await drawnSlugs(hooks, ctx)).toEqual(["0002-plan", "0001-plan"])
})

test("a page of another digest keeps the held rows under the new header, and the next tick retries", async () => {
  const hooks = captureMod()
  const { ctx } = paneContext()
  engineRequests(ctx, paneReplies(dashboardPaneModel(descendingPlans(1))))
  await refreshOpenPane(ctx, REFRESH)
  const newer = dashboardPaneModel(descendingPlans(2))
  const replies = paneReplies(newer)
  const page = panePlansRequest(newer.plans.digest, 0)
  const healthy = replies[page]
  replies[page] = {
    ok: true,
    text: encodePanePlanPage({ digest: OTHER_DIGEST, start: 0, rows: [] }),
  }
  const requests = engineRequests(ctx, replies)
  await refreshOpenPane(ctx, REFRESH)
  const drawn = drawnText(await drawPane(hooks, ctx))
  expect(drawn).toContain("idle; no run is live; 2 plans.")
  expect(await drawnSlugs(hooks, ctx)).toEqual(["0001-plan"])
  replies[page] = healthy
  requests.length = 0
  await refreshOpenPane(ctx, REFRESH)
  expect(requests).toEqual([PANE_REQUEST_ARGUMENT, page])
  expect(await drawnSlugs(hooks, ctx)).toEqual(["0002-plan", "0001-plan"])
})

test("a sequence that cannot advance ends: no rows, too many rows or the wrong start hold nothing new", async () => {
  const model = dashboardPaneModel(descendingPlans(2))
  const { digest, rows } = model.plans
  const replies = paneReplies(model)
  const page = panePlansRequest(digest, 0)
  const stalledPages = [
    { digest, start: 0, rows: [] },
    { digest, start: 0, rows: [...rows, ...rows] },
    { digest, start: 1, rows },
  ]
  await forEachSequentially(stalledPages, async (stalled) => {
    forgetPaneHolder()
    const hooks = captureMod()
    const { ctx } = paneContext()
    const requests = engineRequests(ctx, {
      ...replies,
      [page]: { ok: true, text: encodePanePlanPage(stalled) },
    })
    await refreshOpenPane(ctx, REFRESH)
    expect(requests).toEqual([PANE_REQUEST_ARGUMENT, page])
    expect(drawnText(await drawPane(hooks, ctx))).toContain(PLANS_LOADING_TEXT)
  })
})

test("a list that loses its rows mid-sequence leaves the first pages unheld", async () => {
  const hooks = captureMod()
  const { ctx } = paneContext()
  const model = pagedModel()
  const replies = paneReplies(model)
  const last = Object.keys(replies).at(-1) ?? ""
  replies[last] = {
    ok: true,
    text: encodePanePlanPage({ digest: OTHER_DIGEST, start: 0, rows: [] }),
  }
  engineRequests(ctx, replies)
  await refreshOpenPane(ctx, REFRESH)
  expect(await drawnSlugs(hooks, ctx)).toEqual([])
  expect(drawnText(await drawPane(hooks, ctx))).toContain(PLANS_LOADING_TEXT)
})

test("a refused page shows the unavailable line, logs once without the request command, and the rows return with the engine", async () => {
  const hooks = captureMod()
  const { ctx, logs, transcript } = paneContext()
  const model = dashboardPaneModel([planFixture()])
  const page = panePlansRequest(model.plans.digest, 0)
  const refusal = `${commandLabel(MOD_REQUEST_COMMAND_NAME)} did not run: no pages today`
  const healthy = paneReplies(model)
  engineRequests(ctx, {
    ...healthy,
    [page]: { ok: false, reason: "command-failed", message: refusal },
  })
  await forEachSequentially(Array.from({ length: FAILING_TICKS }), () =>
    refreshOpenPane(ctx, REFRESH),
  )
  expect(drawnText(await drawPane(hooks, ctx))).toEqual([PANE_UNREADABLE_TEXT])
  expect(logs).toEqual([
    "the dashboard pane could not be refreshed: the dashboard request did not run: no pages today",
  ])
  expect(transcript).toEqual([])
  engineRequests(ctx, healthy)
  await refreshOpenPane(ctx, REFRESH)
  expect(drawnText(await drawPane(hooks, ctx))).toContain("0001-add-widget")
})

test("an unreadable page shows the unavailable line and logs the data as unreadable", async () => {
  const hooks = captureMod()
  const { ctx, logs } = paneContext()
  const model = dashboardPaneModel([planFixture()])
  engineRequests(ctx, {
    ...paneReplies(model),
    [panePlansRequest(model.plans.digest, 0)]: { ok: true, text: "not a page" },
  })
  await refreshOpenPane(ctx, REFRESH)
  expect(drawnText(await drawPane(hooks, ctx))).toEqual([PANE_UNREADABLE_TEXT])
  expect(logs).toEqual([
    "the dashboard pane could not be refreshed: Claude Code sent dashboard data that cannot be read",
  ])
})

test("a read a newer one overtook changes nothing, so the pane keeps the newer rows", async () => {
  const hooks = captureMod()
  const { ctx } = paneContext()
  const older = paneReplies(dashboardPaneModel(descendingPlans(1)))
  const newer = paneReplies(dashboardPaneModel(descendingPlans(2)))
  const gate = Promise.withResolvers<void>()
  let reads = 0
  ctx.mcp.call = answeringHello(async (_server, _tool, args) => {
    reads += 1
    if (reads === 1) {
      await gate.promise
      return mcpText(older[String(args.args)])
    }
    return mcpText(newer[String(args.args)])
  })
  const overtaken = refreshOpenPane(ctx, REFRESH)
  await refreshOpenPane(ctx, REFRESH)
  gate.resolve()
  await overtaken
  expect(await drawnSlugs(hooks, ctx)).toEqual(["0002-plan", "0001-plan"])
})
