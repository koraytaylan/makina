import { expect, test } from "bun:test"
import { dashboardLabelLimit, SIDEBAR_MIN_WIDTH } from "../src/dashboardLayout.ts"
import {
  flattenTree,
  planChildTreeOption,
  planIdentity,
  relocateTreeSelection,
  type TreeItem,
  treeBranchKey,
  treeItemKey,
  treeMarker,
  treeParentIndex,
  treeSelectionKey,
} from "../src/dashboardTree.ts"
import type { DashboardPlan, DashboardTask } from "../src/dashboardTypes.ts"
import { displayWidth } from "../src/dashboardWaveLabels.ts"
import { TIMELINE_UNGROUPED_LABEL, timelineView } from "../src/dashboardWaves.ts"
import { required } from "./required.ts"

const WIDTH = 80
/** Chart-mode fallback line of a gated packet: its title and status both say gated. */
const GATED_ROW_LINE = /^W1 · gate: Gate \(gated\) *\[⊘ gated\]$/u

function plan(slug: string, tasks: DashboardTask[]): DashboardPlan {
  return {
    slug,
    tasks,
    title: slug,
    status: "planned",
    progress: "ready",
    outcome: "—",
    scope: "Scope",
    staged: false,
    execution: "not started",
    files: [
      { path: "PLAN.md", content: "Scope" },
      ...tasks.map((entry) => ({ path: entry.filePath, content: entry.title })),
    ],
  }
}

function task(title: string, workstream?: string): DashboardTask {
  return {
    id: "duplicate",
    title,
    filePath: `tasks/${title}.md`,
    status: "todo",
    dependsOn: [],
    workstream,
  }
}

function tree(plans: DashboardPlan[], branches: string[] = []) {
  return flattenTree({
    plans,
    branches,
    expanded: plans.map(planIdentity),
    views: plans.map((entry) => timelineView(entry.tasks, WIDTH)),
  })
}

function expand(owner: DashboardPlan, item: TreeItem): string {
  const key = treeBranchKey(planIdentity(owner), item)
  if (!key) {
    throw new Error("Expected an expandable task branch")
  }
  return key
}

test("task hierarchy preserves duplicate occurrences, fallback groups, and source-file identity", () => {
  const owner = plan("one", [task("First", "Build"), task("Second", "Build"), task("Fallback")])
  const plans = [owner]
  const root: TreeItem = { kind: "tasks", planIndex: 0 }
  expect(tree(plans).map((item) => item.kind)).toEqual(["plan", "timeline", "tasks", "file"])
  const branches = [expand(owner, root)]
  const headers = tree(plans, branches).filter((item) => item.kind === "workstream")
  expect(headers).toHaveLength(2)
  branches.push(...headers.map((item) => expand(owner, item)))
  const items = tree(plans, branches)
  const leaves = items.filter((item) => item.kind === "task")
  expect(leaves.map((item) => owner.files[item.fileIndex]?.path)).toEqual([
    "tasks/First.md",
    "tasks/Second.md",
    "tasks/Fallback.md",
  ])
  for (const leaf of leaves) {
    const parent = items[treeParentIndex(items, leaf)]
    expect(parent?.kind).toBe("workstream")
    let choice: string | undefined
    if (parent && "groupKey" in parent) {
      choice = parent.groupKey
    } else {
      choice = undefined
    }
    expect(choice).toBe(leaf.groupKey)
  }
  const view = timelineView(owner.tasks, WIDTH)
  const option = planChildTreeOption({
    item: required(headers[1], "headers 1"),
    plan: owner,
    view,
    branches,
    limit: WIDTH,
  })
  expect(option?.name).toBe("    ▾ No workstream")
  expect(items.filter((item) => item.kind === "file")).toHaveLength(1)
})

test("same-named workstreams and expansion state stay isolated per plan", () => {
  const plans = [plan("one", [task("First", "Shared")]), plan("two", [task("Second", "Shared")])]
  const roots = tree(plans).filter((item) => item.kind === "tasks")
  const branches = roots.map((item) =>
    expand(required(plans[item.planIndex], "plans item planIndex"), item),
  )
  const headers = tree(plans, branches).filter((item) => item.kind === "workstream")
  branches.push(expand(required(plans[0], "plans 0"), required(headers[0], "headers 0")))
  const items = tree(plans, branches)
  expect(items.filter((item) => item.kind === "task").map((item) => item.planIndex)).toEqual([0])
  expect(treeParentIndex(items, required(headers[1], "headers 1"))).toBe(
    items.findIndex((item) => item.kind === "tasks" && item.planIndex === 1),
  )
  // A refresh replaces objects, not the stable branch identities.
  expect(
    tree(
      plans.map((entry) => structuredClone(entry)),
      branches,
    ),
  ).toEqual(items)
  expect(treeBranchKey("one", { kind: "file", planIndex: 0, fileIndex: 0 })).toBeUndefined()
})

test("empty and entirely ungrouped plans retain an expandable Tasks root", () => {
  const flat = plan("flat", [task("Only")])
  const plans = [plan("empty", []), flat]
  const branches = tree(plans)
    .filter((item) => item.kind === "tasks")
    .map((item) => expand(required(plans[item.planIndex], "plans item planIndex"), item))
  const items = tree(plans, branches)
  expect(items.filter((item) => item.kind === "workstream").map((item) => item.planIndex)).toEqual([
    1,
  ])
  const root = required(
    items.find((item) => item.kind === "tasks" && item.planIndex === 0),
    "items find item item kind tasks item planIndex 0",
  )
  expect(
    planChildTreeOption({
      item: root,
      plan: required(plans[0], "plans 0"),
      view: timelineView([], WIDTH),
      branches,
      limit: WIDTH,
    }),
  ).toEqual({ name: "  ▾ Tasks", description: "0 tasks" })
  const flatView = timelineView(flat.tasks, WIDTH)
  const singular = items.filter((item) => item.planIndex === 1 && item.kind !== "plan")
  expect(
    singular
      .filter((item) => item.kind === "tasks" || item.kind === "workstream")
      .map(
        (item) =>
          planChildTreeOption({ item, plan: flat, view: flatView, branches, limit: WIDTH })
            ?.description,
      ),
  ).toEqual(["1 task", "1 task"])
})

test("selection identity follows a row when plans are inserted above it", () => {
  const original = [plan("0001-a", [task("one")])]
  const before = flattenTree({
    plans: original,
    expanded: [planIdentity(required(original[0], "original 0"))],
    branches: [],
    views: [],
  })
  const fileIndex = before.findIndex((item) => item.kind === "file")
  const key = required(
    treeSelectionKey(original, before, fileIndex),
    "treeSelectionKey original before fileIndex",
  )
  const reloaded = [plan("0002-z", []), ...original]
  const after = flattenTree({
    plans: reloaded,
    expanded: [planIdentity(required(original[0], "original 0"))],
    branches: [],
    views: [],
  })
  const relocated = required(
    relocateTreeSelection(reloaded, after, key),
    "relocateTreeSelection reloaded after key",
  )
  expect(relocated.exact).toBe(true)
  expect(after[relocated.index]).toMatchObject({ kind: "file", planIndex: 1 })
  expect(treeItemKey(reloaded, required(after[relocated.index], "after relocated index"))).toBe(
    key.item,
  )
})

test("a vanished row falls back to its plan row and a vanished plan to nothing", () => {
  const original = [plan("0001-a", [task("one")])]
  const before = flattenTree({
    plans: original,
    expanded: [planIdentity(required(original[0], "original 0"))],
    branches: [],
    views: [],
  })
  const key = required(
    treeSelectionKey(
      original,
      before,
      before.findIndex((item) => item.kind === "file"),
    ),
    "treeSelectionKey original before before findIndex item item kind file",
  )
  const collapsed = [plan("0002-z", []), ...original]
  const rows = flattenTree({ plans: collapsed, expanded: [], branches: [], views: [] })
  expect(relocateTreeSelection(collapsed, rows, key)).toEqual({ index: 1, exact: false })
  const replaced = [plan("0002-z", [])]
  const remaining = flattenTree({ plans: replaced, expanded: [], branches: [], views: [] })
  expect(relocateTreeSelection(replaced, remaining, key)).toBeUndefined()
  expect(treeSelectionKey(original, before, before.length)).toBeUndefined()
})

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
