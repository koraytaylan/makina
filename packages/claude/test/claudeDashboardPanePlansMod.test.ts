/** How the mod reads the plan rows page by page, holds them and fails closed. */
import { beforeEach, expect, test } from "bun:test"
import { forEachSequentially } from "@makina/core/sequential.ts"
import { commandLabel, MOD_REQUEST_COMMAND_NAME } from "../src/commandCatalog.ts"
import { refreshOpenPane } from "../src/modPane.ts"
import { paneHolder } from "../src/modPaneRead.ts"
import { PANE_DIGEST_CHARACTERS } from "../src/paneFields.ts"
import {
  encodePaneModel,
  LEGACY_PANE_REQUEST_ARGUMENT,
  PANE_REQUEST_ARGUMENT,
} from "../src/paneModel.ts"
import { encodePanePlanPage, panePlansRequest } from "../src/panePlanModel.ts"
import { PLANS_LOADING_TEXT } from "../src/panePlansView.tsx"
import { captureMod } from "./claudeBridgeHarness.ts"
import {
  descendingPlans,
  drawPane,
  engineRequests,
  paneContext,
  paneModelOf,
  paneReplies,
  planFixture,
  showPlansTab,
} from "./claudeDashboardPaneFixtures.ts"
import { fakeEngine } from "./claudeFakeEngine.ts"
import { drawnText } from "./claudeModUiHarness.ts"

/** Plans whose rows take several replies, with titles long enough to fill them quickly. */
const PAGED_PLANS = 40
const LARGE_HISTORY = 1000
const LONG_TITLE_CHARACTERS = 150
/** The digest of a list the engine no longer holds. */
const OTHER_DIGEST = "f".repeat(PANE_DIGEST_CHARACTERS)
/** Refresh ticks a persistent page failure runs through. */
const FAILING_TICKS = 3

beforeEach(() => {
  showPlansTab()
})

/** A model of `count` plans with long titles, so its rows take several pages. */
function pagedModel(count = PAGED_PLANS) {
  const title = "t".repeat(LONG_TITLE_CHARACTERS)
  return paneModelOf(descendingPlans(count).map((plan) => ({ ...plan, title })))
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

test("a live clock tick and progress update keep a thousand plans current without paging history", async () => {
  const { ctx } = paneContext()
  const plans = descendingPlans(LARGE_HISTORY, { execution: "complete", elapsedMs: 30_000 })
  const live = { ...plans[LARGE_HISTORY - 1], execution: "running" as const, elapsedMs: 59_000 }
  const history = plans.slice(0, -1)
  engineRequests(ctx, paneReplies(paneModelOf([...history, live])))
  await refreshOpenPane(ctx, REFRESH)
  const held = paneHolder().plans
  expect(held.rows).toHaveLength(LARGE_HISTORY)
  expect(held.rows.at(-1)?.elapsed).toBe("59s")
  const tick = { ...live, elapsedMs: 61_000 }
  const requests = engineRequests(ctx, paneReplies(paneModelOf([...history, tick])))
  await refreshOpenPane(ctx, REFRESH)
  expect(requests).toEqual([PANE_REQUEST_ARGUMENT])
  expect(paneHolder().plans.rows.at(-1)?.elapsed).toBe("1m 1s")
  expect(held.rows.at(-1)?.elapsed).toBe("59s")
  const tokens = { input: 1000, output: 500, reasoning: 0, cacheRead: 0, cacheWrite: 0 }
  const next = paneModelOf([...history, { ...tick, progress: "1/1 tasks", tokens }])
  const changes = engineRequests(ctx, paneReplies(next))
  await refreshOpenPane(ctx, REFRESH)
  expect(changes).toEqual([PANE_REQUEST_ARGUMENT])
  expect(paneHolder().plans.digest).toBe(next.plans.digest)
  expect(paneHolder().plans.rows.at(-1)).toMatchObject({
    progress: "1/1 tasks",
    tokens: "1.5k tok",
  })
  expect(paneHolder().plans.rows[0]).toBe(held.rows[0])
})

test("a historical edit beside a clock tick needs fresh pages, and a stale page updates neither row", async () => {
  const { ctx } = paneContext()
  const [old, live] = descendingPlans(2, { execution: "complete", elapsedMs: 30_000 })
  const running = { ...live, execution: "running" as const }
  engineRequests(ctx, paneReplies(paneModelOf([old, running])))
  await refreshOpenPane(ctx, REFRESH)
  const held = paneHolder().plans
  const next = paneModelOf([
    { ...old, title: "Changed" },
    { ...running, elapsedMs: 32_000 },
  ])
  const page = panePlansRequest(next.plans.digest, 0)
  const healthy = paneReplies(next)
  const requests = engineRequests(ctx, {
    ...healthy,
    [page]: { ok: true, text: encodePanePlanPage({ digest: OTHER_DIGEST, start: 0, rows: [] }) },
  })
  await refreshOpenPane(ctx, REFRESH)
  expect(requests).toEqual([PANE_REQUEST_ARGUMENT, page])
  expect(paneHolder().plans).toBe(held)
  expect(held.rows.map(({ elapsed }) => elapsed)).toEqual(["30s", "30s"])
  engineRequests(ctx, healthy)
  await refreshOpenPane(ctx, REFRESH)
  expect(paneHolder().plans.rows).toEqual(next.plans.rows)
})

test("an older engine can still serve the pane after the mod reloads", async () => {
  const { ctx } = paneContext()
  const model = paneModelOf([planFixture({ execution: "running", elapsedMs: 30_000 })])
  const requests = engineRequests(ctx, {
    ...paneReplies(model),
    [PANE_REQUEST_ARGUMENT]: {
      ok: false,
      reason: "invalid-arguments",
      message: "unexpected mod request",
    },
    [LEGACY_PANE_REQUEST_ARGUMENT]: { ok: true, text: encodePaneModel(model, false) },
  })
  await refreshOpenPane(ctx, REFRESH)
  expect(requests).toEqual([
    PANE_REQUEST_ARGUMENT,
    LEGACY_PANE_REQUEST_ARGUMENT,
    panePlansRequest(model.plans.digest, 0),
  ])
  expect(paneHolder().plans.rows).toEqual(model.plans.rows)
  expect(paneHolder().plans.live).toBeUndefined()
})

test("a changed plan count reads the new rows from the start", async () => {
  const hooks = captureMod()
  const { ctx } = paneContext()
  engineRequests(ctx, paneReplies(paneModelOf(descendingPlans(1))))
  await refreshOpenPane(ctx, REFRESH)
  const newer = paneModelOf(descendingPlans(2))
  const requests = engineRequests(ctx, paneReplies(newer))
  await refreshOpenPane(ctx, REFRESH)
  expect(requests).toEqual([PANE_REQUEST_ARGUMENT, panePlansRequest(newer.plans.digest, 0)])
  expect(await drawnSlugs(hooks, ctx)).toEqual(["0002-plan", "0001-plan"])
})

test("a page of another digest keeps the held rows under the new header, and the next tick retries", async () => {
  const hooks = captureMod()
  const { ctx } = paneContext()
  engineRequests(ctx, paneReplies(paneModelOf(descendingPlans(1))))
  await refreshOpenPane(ctx, REFRESH)
  const newer = paneModelOf(descendingPlans(2))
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
  expect(drawn).toContain(" Plans 2 ")
  expect(await drawnSlugs(hooks, ctx)).toEqual(["0001-plan"])
  replies[page] = healthy
  requests.length = 0
  await refreshOpenPane(ctx, REFRESH)
  expect(requests).toEqual([PANE_REQUEST_ARGUMENT, page])
  expect(await drawnSlugs(hooks, ctx)).toEqual(["0002-plan", "0001-plan"])
})

test("a sequence that cannot advance ends: no rows, too many rows or the wrong start hold nothing new", async () => {
  const model = paneModelOf(descendingPlans(2))
  const { digest, rows } = model.plans
  const replies = paneReplies(model)
  const page = panePlansRequest(digest, 0)
  const stalledPages = [
    { digest, start: 0, rows: [] },
    { digest, start: 0, rows: [...rows, ...rows] },
    { digest, start: 1, rows },
  ]
  await forEachSequentially(stalledPages, async (stalled) => {
    showPlansTab()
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
  const model = paneModelOf([planFixture()])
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
  expect(drawnText(await drawPane(hooks, ctx))).toEqual([
    "makina: dashboard data could not be read (the dashboard request did not run: no pages today). It is read again at the next update; if it stays, reconnect the makina server with /mcp.",
  ])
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
  const model = paneModelOf([planFixture()])
  engineRequests(ctx, {
    ...paneReplies(model),
    [panePlansRequest(model.plans.digest, 0)]: { ok: true, text: "not a page" },
  })
  await refreshOpenPane(ctx, REFRESH)
  expect(drawnText(await drawPane(hooks, ctx))).toEqual([
    "makina: dashboard data could not be read (the Makina engine sent dashboard data that cannot be read). It is read again at the next update; if it stays, reconnect the makina server with /mcp.",
  ])
  expect(logs).toEqual([
    "the dashboard pane could not be refreshed: the Makina engine sent dashboard data that cannot be read",
  ])
})

test("a read a newer one overtook changes nothing, so the pane keeps the newer rows", async () => {
  const hooks = captureMod()
  const { ctx } = paneContext()
  const older = paneReplies(paneModelOf(descendingPlans(1)))
  const newer = paneReplies(paneModelOf(descendingPlans(2)))
  const gate = Promise.withResolvers<void>()
  let reads = 0
  ctx.http.fetch = fakeEngine(async ({ body }) => {
    reads += 1
    if (reads === 1) {
      await gate.promise
      return older[String(body.args)]
    }
    return newer[String(body.args)]
  }).services.http.fetch
  const overtaken = refreshOpenPane(ctx, REFRESH)
  await refreshOpenPane(ctx, REFRESH)
  gate.resolve()
  await overtaken
  expect(await drawnSlugs(hooks, ctx)).toEqual(["0002-plan", "0001-plan"])
})
