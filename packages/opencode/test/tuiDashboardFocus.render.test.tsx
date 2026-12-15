/**
 * The plan the run panel asks the dashboard to select: taken by the dashboard's next plan load, at its
 * mount or at a poll, cleared once taken, and ignored when it names no plan the dashboard lists or has
 * waited too long.
 */

import { afterEach, expect, setSystemTime, test } from "bun:test"
import {
  askDashboardToSelect,
  DASHBOARD_FOCUS_GRACE_MS,
  DASHBOARD_FOCUS_STORAGE_KEY,
  takeDashboardFocus,
} from "../src/tuiDashboardFocus.ts"
import {
  addPlan,
  dashboardHarness,
  disposeDashboardHarness,
  fixture,
  mountDashboard,
  packet,
  renderDashboard,
  SLUG,
  waitFrame,
} from "./tuiDashboardHarness.tsx"

/** The newer plan, which the dashboard lists first and selects by default. */
const NEWER_PLAN = "0002-zeta"

afterEach(async () => {
  setSystemTime()
  await disposeDashboardHarness()
})

/** A dashboard mounted after the run panel asked it to select `plan`. */
async function askedDashboard(plan: string) {
  const harness = dashboardHarness(false)
  askDashboardToSelect(harness.context, plan)
  return await mountDashboard(harness)
}

/** A fixture checkout with two plans: `SLUG` and the newer one the dashboard lists first. */
async function twoPlans(): Promise<void> {
  await fixture([packet("a", "Ash")])
  await addPlan([packet("z", "Zed")], NEWER_PLAN)
}

test("a dashboard opened on a request selects the plan the request names, and clears the request", async () => {
  await twoPlans()
  const harness = await askedDashboard(SLUG)
  const frame = await waitFrame(`Plan: ${SLUG}`)
  expect(frame).not.toContain(`Plan: ${NEWER_PLAN}`)
  expect(harness.remembered.get(DASHBOARD_FOCUS_STORAGE_KEY)).toEqual({
    plan: undefined,
    at: undefined,
  })
})

test("a dashboard that is already open selects the plan at its next load", async () => {
  await twoPlans()
  const harness = await renderDashboard()
  await waitFrame(`Plan: ${NEWER_PLAN}`)
  askDashboardToSelect(harness.context, SLUG)
  harness.tick()
  expect(await waitFrame(`Plan: ${SLUG}`)).not.toContain(`Plan: ${NEWER_PLAN}`)
})

test("a request for a plan the dashboard does not list opens it as usual and is cleared", async () => {
  await twoPlans()
  const harness = await askedDashboard("0009-missing")
  await waitFrame(`Plan: ${NEWER_PLAN}`)
  expect(harness.remembered.get(DASHBOARD_FOCUS_STORAGE_KEY)).toEqual({
    plan: undefined,
    at: undefined,
  })
})

test("a request that waited longer than its grace is dropped and selects nothing", async () => {
  await twoPlans()
  const harness = dashboardHarness(false)
  askDashboardToSelect(harness.context, SLUG)
  setSystemTime(new Date(Date.now() + DASHBOARD_FOCUS_GRACE_MS + 1))
  await mountDashboard(harness)
  await waitFrame(`Plan: ${NEWER_PLAN}`)
  expect(takeDashboardFocus(harness.context)).toBeUndefined()
})

test("root-scoped focus request is preserved across another root and consumed only by its target root", () => {
  const harness = dashboardHarness(false)
  askDashboardToSelect(harness.context, SLUG, "/repo-a")
  expect(takeDashboardFocus(harness.context, "/repo-b")).toBeUndefined()
  expect(takeDashboardFocus(harness.context, "/repo-a")).toBe(SLUG)
  expect(harness.remembered.get(DASHBOARD_FOCUS_STORAGE_KEY)).toEqual({
    plan: undefined,
    at: undefined,
  })
})
