/**
 * The run panel's polls, rendered through the real OpenTUI runtime: what it says before its first
 * poll settles, that "live" follows the runs' execution state, that an older load never replaces a
 * newer one, and that a failed read is visible while a run is drawn without freezing other plans.
 */

import { afterEach, expect, mock, spyOn, test } from "bun:test"
import { mkdir, symlink, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import type { DashboardPlan } from "@makina/core/dashboardTypes.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { factoryActivityPath } from "@makina/core/progress.ts"
import { recordedStage, type StageRecord, stageRecordPath } from "@makina/core/stageRecord.ts"
import { useDashboardFixtures, withDashboardState } from "@makina/core/test/dashboardFixtures.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import type { TestRendererSetup } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import {
  captureSidebarPoll,
  sidebarClaim,
  sidebarContext,
  waitForFrame,
} from "./tuiSidebarFixture.ts"

const scratch = scratchDirectories("makina-sidebar-refresh-")

const WIDTH = 60

const HEIGHT = 40

const PLAN = "0001-add-widget"

const REST_MESSAGE = "No Makina run is live."

/** The dashboard module whose plan load each test serves. */
const dashboardModule = await import("@makina/core/dashboard.ts")

/** The loads of the stale-load test: the first two overlap, the third starts after both ended. */
const OVERLAPPING_LOADS = 2

const LATER_LOAD = 3

/** Waits for the view's loads, at this many milliseconds a look. */
const LOAD_WAIT = { attempts: 800, intervalMs: 5 }

let setup: TestRendererSetup | undefined

afterEach(async () => {
  await setup?.dispose().catch(() => undefined)
  setup = undefined
  mock.restore()
})

/** Render the run panel of `root`'s session. */
async function renderPanel(root: string): Promise<TestRendererSetup> {
  const claim = sidebarClaim(sidebarContext(root))
  setup = await testRender(() => claim({ [SESSION_ID_FIELD]: "sidebar" } as never) as never, {
    width: WIDTH,
    height: HEIGHT,
  })
  return setup
}

/** `plans` with every task retitled `title`. */
function retitled(plans: DashboardPlan[], title: string): DashboardPlan[] {
  return plans.map((plan) => ({
    ...plan,
    tasks: plan.tasks.map((task) => ({ ...task, title })),
  }))
}

/** The row and column of the first frame line containing `needle`. */
function locate(frame: string, needle: string): { x: number; y: number } {
  const lines = frame.split("\n")
  const y = lines.findIndex((line) => line.includes(needle))
  if (y < 0) {
    throw new Error(`The frame shows no ${needle}`)
  }
  return { x: (lines[y] ?? "").indexOf(needle), y }
}

test("before its first poll settles the run panel says it is loading, never that no run is live", async () => {
  await withDashboardState(scratch, "sidebar-first-poll", async ({ root, stateBase }) => {
    await useDashboardFixtures(root, stateBase)
    const plans = await dashboardModule.loadDashboardPlans(root)
    const first = Promise.withResolvers<DashboardPlan[]>()
    captureSidebarPoll()
    const load = spyOn(dashboardModule, "loadDashboardPlans").mockReturnValueOnce(first.promise)
    const panel = await renderPanel(root)
    expect(await pollUntil(() => load.mock.calls.length > 0, LOAD_WAIT)).toBe(true)
    const loading = await waitForFrame(panel, "Loading Makina runs…")
    expect(loading).not.toContain(REST_MESSAGE)
    first.resolve(plans)
    await waitForFrame(panel, "Build widget")
  })
})

test("a live run without task rows is named live, with its phase, not as no run", async () => {
  await withDashboardState(scratch, "sidebar-no-rows", async ({ root, stateBase }) => {
    await useDashboardFixtures(root, stateBase)
    const plans = await dashboardModule.loadDashboardPlans(root)
    spyOn(dashboardModule, "loadDashboardPlans").mockImplementation(() =>
      Promise.resolve(plans.map((plan) => ({ ...plan, tasks: [] }))),
    )
    const frame = await waitForFrame(await renderPanel(root), ["Makina", "1 run live"])
    expect(frame).toContain("running")
    expect(frame).not.toContain(REST_MESSAGE)
  })
})

test("an older load that finishes last never replaces a newer snapshot", async () => {
  await withDashboardState(scratch, "sidebar-stale-load", async ({ root, stateBase }) => {
    await useDashboardFixtures(root, stateBase)
    const plans = await dashboardModule.loadDashboardPlans(root)
    const poll = captureSidebarPoll()
    const panel = await renderPanel(root)
    const overview = await waitForFrame(panel, ["RUNNING", "Build widget"])
    const stale = Promise.withResolvers<DashboardPlan[]>()
    const fresh = Promise.withResolvers<DashboardPlan[]>()
    const held = Promise.withResolvers<DashboardPlan[]>()
    const load = spyOn(dashboardModule, "loadDashboardPlans")
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(fresh.promise)
      .mockReturnValueOnce(held.promise)
    // The poll starts the older load; a press on the task starts the newer one.
    poll.run()
    expect(await pollUntil(() => load.mock.calls.length === 1, LOAD_WAIT)).toBe(true)
    const card = locate(overview, "Build widget")
    await panel.mockMouse.click(card.x, card.y)
    const detail = await waitForFrame(panel, "×")
    expect(await pollUntil(() => load.mock.calls.length === OVERLAPPING_LOADS, LOAD_WAIT)).toBe(
      true,
    )
    const close = locate(detail, "×")
    await panel.mockMouse.click(close.x, close.y)
    fresh.resolve(retitled(plans, "Fresh widget"))
    await waitForFrame(panel, "Fresh widget")
    stale.resolve(plans.map((plan) => ({ ...plan, execution: "not started", tasks: [] })))
    // A poll starts a load only once no other is in flight, so a third load shows the older one ended.
    const ended = await pollUntil(() => {
      if (load.mock.calls.length >= LATER_LOAD) {
        return true
      }
      poll.run()
      return false
    }, LOAD_WAIT)
    expect(ended).toBe(true)
    await panel.renderOnce()
    const frame = panel.captureCharFrame()
    expect(frame).toContain("Fresh widget")
    expect(frame).not.toContain(REST_MESSAGE)
    held.resolve(plans)
  })
})

test("a failed poll is named under the drawn run, whose rows stay", async () => {
  await withDashboardState(scratch, "sidebar-failed-poll", async ({ root, stateBase }) => {
    await useDashboardFixtures(root, stateBase)
    const poll = captureSidebarPoll()
    const panel = await renderPanel(root)
    await waitForFrame(panel, ["RUNNING", "Build widget"])
    spyOn(dashboardModule, "loadDashboardPlans").mockRejectedValue(new Error("plans unreadable"))
    poll.run()
    const frame = await waitForFrame(panel, "makina: refresh failed: plans unreadable")
    expect(frame).toContain("Build widget")
    expect(frame).toContain("RUNNING")
  })
})

test("one plan's unreadable stage record is named for that plan and leaves the other plans' records", async () => {
  await withDashboardState(scratch, "sidebar-bad-record", async ({ root, stateBase }) => {
    await useDashboardFixtures(root, stateBase)
    const other = "0002-other-widget"
    const plans = await dashboardModule.loadDashboardPlans(root)
    spyOn(dashboardModule, "loadDashboardPlans").mockImplementation(() =>
      Promise.resolve([
        ...plans,
        ...retitled(plans, "Other widget").map((plan) => ({ ...plan, slug: other })),
      ]),
    )
    const otherRecord = recordedStage({ cards: {}, recent: [] } satisfies StageRecord, {
      root,
      plan: other,
      task: "widget",
      stage: "develop",
      note: "other round",
      at: 1000,
    })
    await mkdir(dirname(stageRecordPath(root, other)), { recursive: true })
    await writeFile(stageRecordPath(root, other), JSON.stringify(otherRecord))
    const unreadable = stageRecordPath(root, PLAN)
    await mkdir(dirname(unreadable), { recursive: true })
    await writeFile(`${unreadable}.target`, JSON.stringify({ cards: {}, recent: [] }))
    await symlink(`${unreadable}.target`, unreadable)
    const frame = await waitForFrame(await renderPanel(root), ["other round", `makina: ${PLAN}:`])
    expect(frame).toContain("Build widget")
    expect(frame).toContain("Other widget")
  })
})

test("one plan's unreadable activity snapshot is named for that plan and leaves the other plans", async () => {
  await withDashboardState(scratch, "sidebar-bad-activity", async ({ root, stateBase }) => {
    await useDashboardFixtures(root, stateBase)
    const other = "0002-other-widget"
    const plans = await dashboardModule.loadDashboardPlans(root)
    spyOn(dashboardModule, "loadDashboardPlans").mockImplementation(() =>
      Promise.resolve([
        ...plans,
        ...retitled(plans, "Other widget").map((plan) => ({ ...plan, slug: other })),
      ]),
    )
    await mkdir(factoryActivityPath(root, PLAN), { recursive: true })
    const frame = await waitForFrame(await renderPanel(root), [
      "Other widget",
      `makina: ${PLAN}: `,
      "is not a regular file",
    ])
    expect(frame).toContain("Build widget")
    expect(frame).not.toContain("refresh failed")
  })
})

test("a read failure longer than the panel is one line that keeps its plan and its cause", async () => {
  await withDashboardState(scratch, "sidebar-long-failure", async ({ root, stateBase }) => {
    await useDashboardFixtures(root, stateBase)
    await mkdir(factoryActivityPath(root, PLAN), { recursive: true })
    const cause = "is not a regular file"
    const frame = await waitForFrame(await renderPanel(root), ["Build widget", cause])
    const line = frame.split("\n")[locate(frame, cause).y] ?? ""
    expect(line).toContain(`makina: ${PLAN}: `)
    expect(line).toContain("…")
    expect(frame).not.toContain(root)
  })
})
