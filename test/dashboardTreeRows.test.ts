import { expect, test } from "bun:test"
import { dashboardLabelLimit, SIDEBAR_MIN_WIDTH } from "../src/dashboardLayout.ts"
import {
  flattenTree,
  planChildTreeOption,
  planIdentity,
  type TreeItem,
  treeMarker,
} from "../src/dashboardTree.ts"
import type { DashboardPlan } from "../src/dashboardTypes.ts"
import { displayWidth } from "../src/dashboardWaveLabels.ts"
import { TIMELINE_UNGROUPED_LABEL, timelineView } from "../src/dashboardWaves.ts"
import { expand, GATED_ROW_LINE, plan, task, tree, WIDTH } from "./dashboardTreeFixtures.ts"
import { required } from "./required.ts"

test("staged, batch and published copies of one slug have distinct identities", () => {
  const published = plan("0001-a", [])
  const staged = { ...published, staged: true }
  const batch = { ...staged, planningBranch: "plans/a" }
  const copies = [published, staged, batch]
  expect(new Set(copies.map(planIdentity)).size).toBe(copies.length)
})

test("a published plan and a staged copy sharing its slug keep separate expansion state", () => {
  const published = plan("0001-a", [task("Published", "Shared")])
  const staged = { ...plan("0001-a", [task("Draft", "Shared")]), staged: true }
  const plans = [published, staged]
  const views = plans.map((entry) => timelineView(entry.tasks, WIDTH))
  const onlyPublished = flattenTree({
    plans,
    expanded: [planIdentity(published)],
    branches: [],
    views,
  })
  expect(onlyPublished.map((item) => [item.kind, item.planIndex])).toEqual([
    ["plan", 0],
    ["timeline", 0],
    ["tasks", 0],
    ["file", 0],
    ["plan", 1],
  ])
  const both = plans.map(planIdentity)
  const root: TreeItem = { kind: "tasks", planIndex: 0 }
  const branches = [expand(published, root)]
  const items = flattenTree({ plans, expanded: both, branches, views })
  expect(items.filter((item) => item.kind === "workstream").map((item) => item.planIndex)).toEqual([
    0,
  ])
  const stagedRoot = required(
    items.find((item) => item.kind === "tasks" && item.planIndex === 1),
    "items find item item kind tasks item planIndex 1",
  )
  const option = (owner: DashboardPlan, item: TreeItem, index: number) =>
    planChildTreeOption({ item, plan: owner, view: views[index], branches, limit: WIDTH })?.name
  expect(option(published, root, 0)).toBe("  ▾ Tasks")
  expect(option(staged, stagedRoot, 1)).toBe("  ▸ Tasks")
})

test("one disclosure marker vocabulary serves every expandable row", () => {
  expect(treeMarker(true)).toBe("▾")
  expect(treeMarker(false)).toBe("▸")
  expect(TIMELINE_UNGROUPED_LABEL).toBe("No workstream")
})

test("gated packets stay listed, read as gated and are named in every task count", () => {
  const gate = { ...task("Gate", "Build"), id: "gate", gated: true }
  const owner = plan("one", [task("Work", "Build"), gate])
  const root: TreeItem = { kind: "tasks", planIndex: 0 }
  const branches = [expand(owner, root)]
  const header = required(
    tree([owner], branches).find((item) => item.kind === "workstream"),
    "tree owner branches find item item kind workstream",
  )
  branches.push(expand(owner, header))
  const items = tree([owner], branches)
  const view = timelineView(owner.tasks, WIDTH)
  const option = (item: TreeItem) =>
    planChildTreeOption({ item, plan: owner, view, branches, limit: WIDTH })
  expect(option(root)?.description).toBe("2 tasks (1 gated)")
  expect(option(header)?.description).toBe("2 tasks (1 gated)")
  const leaves = items.filter((item) => item.kind === "task").map(option)
  expect(leaves).toEqual([
    { name: "      duplicate: Work", description: "○ todo" },
    { name: "      gate: Gate (gated)", description: "⊘ gated" },
  ])
  const gatedRow = view.groups.flatMap((group) => group.rows).find((row) => row.task === gate)
  expect(gatedRow?.line).toMatch(GATED_ROW_LINE)
})

test("only direct task packets leave the document list; nested tasks/ markdown stays a file row", () => {
  const packet = { ...task("a"), id: "a" }
  const owner = plan("nested", [packet])
  owner.files.push({ path: "tasks/notes/x.md", content: "Notes" })
  const branches = [expand(owner, { kind: "tasks", planIndex: 0 })]
  for (const header of tree([owner], branches).filter((item) => item.kind === "workstream")) {
    branches.push(expand(owner, header))
  }
  const items = tree([owner], branches)
  const files = items.filter((item) => item.kind === "file")
  expect(files.map((item) => owner.files[item.fileIndex]?.path)).toEqual([
    "PLAN.md",
    "tasks/notes/x.md",
  ])
  const leaves = items.filter((item) => item.kind === "task")
  expect(leaves.map((item) => owner.files[item.fileIndex]?.path)).toEqual(["tasks/a.md"])
})

test("every row below a plan entry indents by its depth, and only the plan row is left out", () => {
  const owner = plan("depths", [task("Work", "Build")])
  const root: TreeItem = { kind: "tasks", planIndex: 0 }
  const branches = [expand(owner, root)]
  const header = required(
    tree([owner], branches).find((item) => item.kind === "workstream"),
    "tree owner branches find item item kind workstream",
  )
  branches.push(expand(owner, header))
  const view = timelineView(owner.tasks, WIDTH)
  const names = tree([owner], branches).map(
    (item) => planChildTreeOption({ item, plan: owner, view, branches, limit: WIDTH })?.name,
  )
  expect(names).toEqual([
    undefined,
    "  Timeline",
    "  ▾ Tasks",
    "    ▾ Build",
    "      duplicate: Work",
    "  PLAN.md",
  ])
})

test("the minimum sidebar shows Timeline and fallback workstream rows whole and cuts a long workstream", () => {
  const owner = plan("one", [task("Fallback"), task("Long", "W".repeat(WIDTH))])
  const view = timelineView(owner.tasks, WIDTH)
  const branches = [expand(owner, { kind: "tasks", planIndex: 0 })]
  const budget = dashboardLabelLimit(SIDEBAR_MIN_WIDTH)
  const name = (item: TreeItem, limit: number) =>
    planChildTreeOption({ item, plan: owner, view, branches, limit })?.name ?? ""
  const timeline: TreeItem = { kind: "timeline", planIndex: 0 }
  const headers = tree([owner], branches).filter((item) => item.kind === "workstream")
  const fallback = headers.find((item) => name(item, WIDTH).endsWith(TIMELINE_UNGROUPED_LABEL))
  const long = headers.find((item) => item !== fallback)
  if (!(fallback && long)) {
    throw new Error("expected a fallback and a named workstream header")
  }
  expect(name(timeline, budget)).toBe(name(timeline, WIDTH))
  expect(name(fallback, budget)).toBe(name(fallback, WIDTH))
  expect(name(long, budget)).not.toBe(name(long, WIDTH))
  expect(displayWidth(name(long, budget))).toBeLessThanOrEqual(budget)
})
