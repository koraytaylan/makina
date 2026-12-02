import { afterEach, expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { Checkpoint, TaskCheckpoint } from "@makina/core/checkpointTypes.ts"
import { TIMELINE_UNGROUPED_LABEL } from "@makina/core/dashboardWaves.ts"
import { DEFAULT_BASE_BRANCH } from "@makina/core/types.ts"
import { createSignal } from "solid-js"
import {
  disposeDashboardHarness,
  fixture,
  NARROW_WIDTH,
  packet,
  renderDashboard,
  root,
  SLUG,
  WIDE_WIDTH,
  waitFrame,
} from "./tuiDashboardHarness.tsx"
import {
  COMPACT_WIDTH,
  checkpointTask,
  FIXTURE_BASE_OID,
  GROUPED_TIMELINE_ORDER,
  GROUPED_UNRESOLVED_COUNT,
  occurrences,
  SMALLEST_WIDTH,
  SUBTITLE,
  selectTimeline,
} from "./tuiDashboardHelpers1.tsx"

afterEach(disposeDashboardHarness)

test("panel width reactively changes chart to compact without new state", async () => {
  await fixture([packet("a", "Ash"), packet("b", "Bee", "done", { dependencies: ["a"] })])
  const [width, setWidth] = createSignal(WIDE_WIDTH)
  const harness = await renderDashboard(WIDE_WIDTH, width)
  selectTimeline(harness)
  expect(await waitFrame(SUBTITLE)).toContain("W1")
  setWidth(NARROW_WIDTH)
  const frame = await waitFrame("W2 · b: Bee [✓ done]")
  expect(occurrences(frame, "W1 · a: Ash [○ todo]")).toBe(1)
  expect(occurrences(frame, "W2 · b: Bee [✓ done]")).toBe(1)
  expect(frame).toContain(SUBTITLE)
})
test("captured dashboard poll updates a rewritten checkpoint stage", async () => {
  await fixture([packet("a", "Ash"), packet("d", "Done", "done")])
  const directory = join(root, ".makina/factory", SLUG)
  await mkdir(directory, { recursive: true })
  const checkpoint = (stage: TaskCheckpoint["stage"]) =>
    JSON.stringify({
      slug: SLUG,
      phase: "running",
      planDir: join(root, "docs/plans", SLUG),
      baseBranch: DEFAULT_BASE_BRANCH,
      base: FIXTURE_BASE_OID,
      planBranch: "plan/widget",
      integrationWorktree: root,
      startedAt: 0,
      updatedAt: 0,
      tasks: {
        a: checkpointTask(stage, "a"),
        d: checkpointTask(stage, "d"),
      },
    } satisfies Checkpoint)
  await writeFile(join(directory, "state.json"), checkpoint("develop"))
  await writeFile(join(directory, "run.lock"), "active\n")
  const harness = await renderDashboard()
  selectTimeline(harness)
  expect(await waitFrame("a: Ash (develop)")).toContain("▓")
  await writeFile(join(directory, "state.json"), checkpoint("review"))
  harness.tick()
  const frame = await waitFrame(["a: Ash (review)", "d: Done (review)"])
  expect(occurrences(frame, "a: Ash (review)")).toBe(1)
  expect(frame).toContain("▒")
  expect(frame).not.toContain("a: Ash (develop)")
  // A published done status remains authoritative even while the checkpoint says review.
  expect(frame).toContain("█")
  expect(occurrences(frame, "d: Done (review)")).toBe(1)
  harness.run("plan.next") // Tasks root.
  harness.run("tree.expand.right")
  harness.run("plan.next") // No workstream.
  harness.run("tree.expand.right")
  harness.run("plan.next") // First task.
  await waitFrame(["◇ review (review)", "✓ done (review)", "Packet body Ash"])
  await writeFile(join(directory, "state.json"), checkpoint("failed"))
  harness.tick()
  await waitFrame(["✗ failed (failed)", "✓ done (failed)"], "◇ review (review)")
})
test("all unresolved occurrences retain distinct labels and exact reason markers", async () => {
  await fixture([
    packet("d", "First"),
    packet("d", "Second"),
    packet("u", "Missing", "todo", { dependencies: ["absent"] }),
    packet("c", "Loop", "todo", { dependencies: ["c"] }),
    packet("a", "Ambiguous", "todo", { dependencies: ["d"] }),
    packet("t", "Blocked", "todo", { dependencies: ["u"] }),
  ])
  const harness = await renderDashboard()
  selectTimeline(harness)
  const frame = await waitFrame("! upstream-unresolved · t: Blocked [○ todo]")
  expect(occurrences(frame, "Unresolved")).toBe(1)
  for (const line of [
    "! duplicate-id · d: First [○ todo]",
    "! duplicate-id · d: Second [○ todo]",
    "! unknown-dependency · u: Missing [○ todo]",
    "! cycle, upstream-unresolved · c: Loop [○ todo]",
    "! ambiguous-dependency · a: Ambiguous [○ todo]",
    "! upstream-unresolved · t: Blocked [○ todo]",
  ]) {
    expect(occurrences(frame, line)).toBe(1)
  }
})
test("broken YAML retains filename-stem id and filename title", async () => {
  await fixture(["---\nid: [broken\n---\nBroken packet.\n"])
  const harness = await renderDashboard()
  selectTimeline(harness)
  const frame = await waitFrame("0-packet: 0-packet.md")
  expect(occurrences(frame, "0-packet: 0-packet.md")).toBe(1)
  expect(frame).toContain("?")
})
test("expanded plan document and packet remain file-only Markdown", async () => {
  await fixture([packet("a", "Ash")])
  const harness = await renderDashboard()
  selectTimeline(harness)
  await waitFrame(SUBTITLE)
  harness.run("plan.next")
  harness.run("plan.next")
  let frame = await waitFrame("Build the widget", "Outcome:")
  expect(frame).toContain("Build the widget")
  expect(frame).not.toContain(SUBTITLE)
  expect(frame).not.toContain("W1")
  expect(frame).not.toContain("Scope")
  expect(frame).not.toContain("Execution:")
  harness.run("plan.previous") // Tasks root.
  harness.run("tree.expand.right")
  harness.run("plan.next") // No workstream.
  harness.run("tree.expand.right")
  harness.run("plan.next") // Task packet.
  frame = await waitFrame("Packet body Ash.")
  expect(frame).toContain("tasks/0-packet.md")
  expect(frame).not.toContain(SUBTITLE)
  expect(frame).not.toContain("W1")
  expect(frame).not.toContain("Scope")
  expect(frame).not.toContain("Execution:")
})
test("compact panel at width 40 retains each wrapped row segment once", async () => {
  await fixture([packet("a", "Ash"), packet("b", "Bee", "done", { dependencies: ["a"] })])
  const harness = await renderDashboard(NARROW_WIDTH)
  selectTimeline(harness)
  // The preserved sidebar and padding leave nine detail columns.
  const segments = ["W1 · a:", "Ash", "todo]", "W2 · b:", "Bee", "done]"]
  const frame = await waitFrame(segments)
  for (const segment of segments) {
    expect(occurrences(frame, segment)).toBe(1)
  }
  expect(frame).not.toContain(SUBTITLE)
})
test("compact panel at width 55 retains all four dependency rows once", async () => {
  await fixture([
    packet("a", "Ash"),
    packet("b", "Bee", "done", { dependencies: ["a"] }),
    packet("c", "Cat", "failed", { dependencies: ["b"] }),
    packet("d", "Dew", "todo", { dependencies: ["c"] }),
  ])
  const harness = await renderDashboard(COMPACT_WIDTH)
  selectTimeline(harness)
  // Four waves require 25 chart columns; the real detail viewport has only 24.
  const rows = [
    "W1 · a: Ash [○ todo]",
    "W2 · b: Bee [✓ done]",
    "W3 · c: Cat [✗ failed]",
    "W4 · d: Dew [○ todo]",
  ]
  const frame = await waitFrame(rows)
  for (const row of rows) {
    expect(occurrences(frame, row)).toBe(1)
  }
  expect(frame).not.toContain(SUBTITLE)
})
test("the ungrouped timeline header stays whole in a 55-column terminal", async () => {
  await fixture([packet("a", "Ash", "todo", { workstream: "B" }), packet("b", "Bee")])
  const harness = await renderDashboard(COMPACT_WIDTH)
  selectTimeline(harness)
  const frame = await waitFrame(`▾ ${TIMELINE_UNGROUPED_LABEL} · 1 task`)
  expect(occurrences(frame, `▾ ${TIMELINE_UNGROUPED_LABEL} · 1 task`)).toBe(1)
})
test("terminal width 24 preserves sidebar clipping without a detail viewport or crash", async () => {
  await fixture([packet("a", "Ash"), packet("b", "Bee", "done", { dependencies: ["a"] })])
  const harness = await renderDashboard(SMALLEST_WIDTH)
  selectTimeline(harness)
  const frame = await waitFrame([SLUG, "todo", "↑↓ navigate"])
  expect(occurrences(frame, SLUG)).toBe(1)
  // The preserved 28-column sidebar exceeds the terminal; no detail content can fit.
  for (const detail of ["Outcome:", SUBTITLE, "W1", "W2", "Ash", "Bee", "Scope"]) {
    expect(frame).not.toContain(detail)
  }
})
test("grouped Timeline preserves deterministic headers and unresolved occurrences", async () => {
  await fixture([
    packet("z", "Later", "done", { dependencies: ["b"], workstream: "a" }),
    packet("b", "Base", "todo", { workstream: "B" }),
    packet("d", "First", "todo", { workstream: "B" }),
    packet("d", "Second", "todo", { workstream: "a" }),
    packet("u", "Missing", "todo", { dependencies: ["absent"], workstream: "B" }),
    packet("c", "Loop", "todo", { dependencies: ["c"], workstream: "a" }),
    packet("a", "Ambiguous", "todo", { dependencies: ["d"], workstream: "a" }),
    packet("t", "Blocked", "todo", { dependencies: ["u"] }),
    packet("f", "Fallback", "todo", { dependencies: ["z"] }),
  ])
  const harness = await renderDashboard()
  selectTimeline(harness)
  const frame = await waitFrame("f: Fallback")
  let previous = -1
  for (const value of GROUPED_TIMELINE_ORDER) {
    const index = frame.indexOf(value, previous + 1)
    expect(index).toBeGreaterThan(previous)
    previous = index
  }
  expect(occurrences(frame, "Unresolved")).toBe(GROUPED_UNRESOLVED_COUNT)
  for (const label of [
    "b: Base",
    "z: Later",
    "d: First",
    "d: Second",
    "u: Missing",
    "c: Loop",
    "a: Ambiguous",
    "f: Fallback",
    "t: Blocked",
  ]) {
    expect(occurrences(frame, label)).toBe(1)
  }
})
