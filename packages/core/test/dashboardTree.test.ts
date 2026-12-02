import { expect, test } from "bun:test"
import {
  flattenTree,
  planChildTreeOption,
  planIdentity,
  relocateTreeSelection,
  type TreeItem,
  treeBranchKey,
  treeItemKey,
  treeParentIndex,
  treeSelectionKey,
} from "../src/dashboardTree.ts"
import { timelineView } from "../src/dashboardWaves.ts"
import { expand, plan, task, tree, WIDTH } from "./dashboardTreeFixtures.ts"
import { required } from "./required.ts"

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
