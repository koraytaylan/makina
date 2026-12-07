/** The dependency view both dashboards read: what each plan needs and how each need stands, and what it holds back. */
import { expect, test } from "bun:test"
import {
  dependencyViews,
  needsText,
  planLabel,
  unblocksText,
} from "../src/dashboardDependencies.ts"
import type { DashboardPlan } from "../src/dashboardTypes.ts"
import type { PlanDependencyState } from "../src/statusDependencies.ts"

/** A plan of `slug` that depends on `dependencies`. */
function plan(slug: string, dependencies?: PlanDependencyState[]): DashboardPlan {
  return {
    slug,
    title: slug,
    status: "todo",
    progress: "0/1",
    outcome: "",
    scope: "",
    tasks: [],
    files: [],
    staged: false,
    execution: "not started",
    ...(dependencies !== undefined && { dependencies }),
  }
}

const COMPLETE = (dep: string): PlanDependencyState => ({ dep, state: "complete" })
const WAITING = (dep: string): PlanDependencyState => ({
  dep,
  state: "waiting",
  detail: `${dep} is 'todo'`,
})
const MISSING = (dep: string): PlanDependencyState => ({
  dep,
  state: "missing",
  detail: `${dep}: no plan directory`,
})

test("a plan needs what it depends on, marked by where each stands, in the order it names them", () => {
  const [view] = dependencyViews([
    plan("0005-user", [COMPLETE("0001-base"), WAITING("0003-mid"), MISSING("0009-gone")]),
  ])
  expect(view?.needs).toEqual([
    { slug: "0001-base", state: "complete", mark: "✓" },
    { slug: "0003-mid", state: "waiting", mark: "○", detail: "0003-mid is 'todo'" },
    { slug: "0009-gone", state: "missing", mark: "✗", detail: "0009-gone: no plan directory" },
  ])
  expect(needsText(view?.needs ?? [])).toBe("0001 ✓ · 0003 ○ · 0009 ✗")
})

test("a plan holds back exactly the plans that still wait on it, in slug order, and none once they are released", () => {
  const views = dependencyViews([
    plan("0006-late", [WAITING("0003-mid")]),
    plan("0005-user", [WAITING("0003-mid"), COMPLETE("0001-base")]),
    plan("0003-mid", [WAITING("0001-base")]),
    plan("0001-base"),
  ])
  expect(views.map((view) => view.unblocks)).toEqual([
    [],
    [],
    ["0005-user", "0006-late"],
    ["0003-mid"],
  ])
  // The base is complete for the plan above it, so it holds nothing back there.
  const released = dependencyViews([plan("0003-mid", [COMPLETE("0001-base")]), plan("0001-base")])
  expect(released.map((view) => view.unblocks)).toEqual([[], []])
  expect(unblocksText(["0005-user", "0006-late"])).toBe("0005, 0006")
})

test("a plan with no dependencies, or whose slug has no number, is shown by what it is", () => {
  expect(dependencyViews([plan("0001-base")])).toEqual([{ needs: [], unblocks: [] }])
  expect(planLabel("0004-add-widget")).toBe("0004")
  expect(planLabel("custom")).toBe("custom")
  expect(needsText([{ slug: "custom", state: "waiting", mark: "○", detail: "x" }])).toBe("custom ○")
})
