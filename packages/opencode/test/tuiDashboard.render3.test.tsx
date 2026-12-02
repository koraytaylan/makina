import { afterEach, expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { Checkpoint } from "@makina/core/checkpointTypes.ts"
import { truncateLabel } from "@makina/core/dashboardWaveLabels.ts"
import { INVOKING_SESSION_ID_KEY } from "@makina/core/externalKeys.ts"
import { DEFAULT_BASE_BRANCH } from "@makina/core/types.ts"
import {
  addPlan,
  disposeDashboardHarness,
  fixture,
  packet,
  renderDashboard,
  root,
  SLUG,
  setup,
  WIDE_WIDTH,
  waitFrame,
} from "./tuiDashboardHarness.tsx"
import {
  FIXTURE_BASE_OID,
  GROUP_LABEL_LIMIT,
  LONG_WORKSTREAMS,
  occurrences,
  runCommands,
  SUBTITLE,
  selectedTimelineText,
  selectTimeline,
  togglePackets,
  waveHeaderGeometry,
  waveHeaderStart,
} from "./tuiDashboardHelpers1.tsx"

afterEach(disposeDashboardHarness)

test("timeline arrows navigate rows, open task details, and collapse back to the sidebar", async () => {
  await fixture(togglePackets())
  const harness = await renderDashboard()
  selectTimeline(harness)
  let frame = await waitFrame(["b: Base", "a: After", "! unknown-dependency · u: Missing"])
  const { columns: waveColumns, w1Start } = waveHeaderGeometry(frame)
  // Right enters the timeline and repeated right only expands its first group.
  runCommands(harness, ["tree.expand.right", "tree.expand.enter"])
  await setup?.renderOnce()
  expect(selectedTimelineText()).toBe("▾ B · 2 tasks")
  harness.run("tree.collapse")
  frame = await waitFrame("▸ B · 2 tasks", "b: Base")
  expect(frame).not.toContain("u: Missing")
  expect(occurrences(frame, "a: After")).toBe(1)
  expect(frame).not.toContain("Workstream")
  expect(frame).toContain(waveColumns)
  expect(waveHeaderStart(frame, waveColumns)).toBe(w1Start)
  harness.run("tree.expand.enter")
  frame = await waitFrame(["▾ B · 2 tasks", "b: Base", "! unknown-dependency · u: Missing"])
  expect(occurrences(frame, "b: Base")).toBe(1)
  expect(occurrences(frame, "u: Missing")).toBe(1)
  // Down skips subtitle and wave headings and selects the first actual task.
  runCommands(harness, ["plan.next", "tree.expand.right"])
  await waitFrame(["tasks/0-packet.md", "Packet body Base"], SUBTITLE)
  harness.run("tree.collapse")
  await waitFrame("b: Base", "Packet body Base")
  expect(selectedTimelineText()).toContain("b: Base")
  // Left on a task collapses its workstream and selects the parent header.
  harness.run("tree.collapse")
  await waitFrame("▸ B · 2 tasks", "b: Base")
  expect(selectedTimelineText()).toBe("▸ B · 2 tasks")
  harness.run("tree.collapse")
  await setup?.renderOnce()
  expect(selectedTimelineText()).toBeUndefined()
  harness.run("tree.expand.right")
  harness.run("plan.next")
  harness.run("tree.collapse")
  frame = await waitFrame("▸ a · 1 task", "a: After")
  expect(frame).not.toContain("b: Base")
  harness.run("tree.collapse") // Already-collapsed workstream returns to the sidebar.
  await setup?.renderOnce()
  expect(selectedTimelineText()).toBeUndefined()
  harness.run("plan.next")
  harness.run("plan.next")
  await waitFrame("Build the widget", SUBTITLE)
  harness.run("tree.collapse")
  await waitFrame("Build the widget", SUBTITLE)
})
test("same-named workstreams stay isolated across plans and refresh", async () => {
  const secondSlug = "0000-other"
  await fixture([packet("a", "Original", "todo", { workstream: "Shared" })])
  const other = await addPlan([packet("b", "Other", "todo", { workstream: "Shared" })], secondSlug)
  const harness = await renderDashboard()
  selectTimeline(harness)
  harness.run("tree.expand.right")
  harness.run("tree.collapse")
  await waitFrame("▸ Shared · 1 task", "a: Original")
  harness.run("tree.collapse")
  harness.run("tree.collapse")
  harness.run("tree.collapse") // Collapse original plan.
  harness.run("plan.next")
  selectTimeline(harness)
  let frame = await waitFrame(["▾ Shared · 1 task", "b: Other"])
  expect(occurrences(frame, "b: Other")).toBe(1)
  await writeFile(join(other, "STATUS.md"), "# Plan 0000 — Widget\n- **Status:** Refreshed.\n")
  harness.tick()
  frame = await waitFrame(["Refreshed", "b: Other"])
  expect(frame).toContain("▾ Shared · 1 task")
  harness.run("tree.collapse")
  harness.run("plan.previous")
  selectTimeline(harness)
  frame = await waitFrame("▸ Shared · 1 task", "a: Original")
  harness.run("tree.expand.right")
  harness.run("tree.expand.enter")
  frame = await waitFrame("a: Original")
  expect(occurrences(frame, "a: Original")).toBe(1)
})
test("workstream rows stay in the timeline rather than duplicating in the sidebar", async () => {
  await fixture([
    packet("x", "One", "todo", { workstream: LONG_WORKSTREAMS[0] }),
    packet("y", "Two", "todo", { workstream: LONG_WORKSTREAMS[1] }),
  ])
  const harness = await renderDashboard()
  selectTimeline(harness)
  harness.run("tree.expand.right")
  const expectedNames = LONG_WORKSTREAMS.map((raw) => truncateLabel(raw, GROUP_LABEL_LIMIT))
  expect(new Set(expectedNames).size).toBe(LONG_WORKSTREAMS.length)
  const frame = await waitFrame(expectedNames)
  for (const expected of expectedNames) {
    expect(occurrences(frame, expected)).toBe(1)
  }
  expect(frame).not.toContain("Workstream")
  expect(occurrences(frame, "2 tasks")).toBe(2)
})
test("empty plan Timeline shows the exact empty message", async () => {
  await fixture()
  const harness = await renderDashboard()
  selectTimeline(harness)
  const frame = await waitFrame("No task packets found.", "Outcome:")
  expect(frame.indexOf("Timeline")).toBeLessThan(frame.indexOf("No task packets found."))
  expect(occurrences(frame, "No task packets found.")).toBe(1)
  for (const absent of [SUBTITLE, "W1", "Scope", "Outcome:", "Execution:", "Build the widget"]) {
    expect(frame).not.toContain(absent)
  }
  expect(frame).toContain("0 tasks")
  harness.run("tree.expand.right")
  harness.run("plan.next")
  harness.run("plan.previous")
  harness.run("tree.collapse")
  harness.run("plan.next")
  harness.run("plan.next")
  await waitFrame("Build the widget", "No task packets found.")
})
test("flat timeline focuses only task rows and opens the exact duplicate-ID packet", async () => {
  await fixture([packet("same", "First"), packet("same", "Second")])
  const harness = await renderDashboard()
  selectTimeline(harness)
  harness.run("tree.expand.right")
  await waitFrame("same: First")
  expect(selectedTimelineText()).toContain("same: First")
  harness.run("plan.previous")
  await setup?.renderOnce()
  expect(selectedTimelineText()).toContain("same: Second")
  harness.run("tree.expand.right")
  await waitFrame(["tasks/1-packet.md", "Packet body Second"], "Packet body First")
  expect(harness.enabled("plan.next")).toBe(false)
  harness.run("tree.collapse")
  await waitFrame("same: Second", "Packet body Second")
  expect(selectedTimelineText()).toContain("same: Second")
  harness.run("tree.collapse")
  await setup?.renderOnce()
  expect(selectedTimelineText()).toBeUndefined()
  harness.run("plan.next")
  harness.run("plan.next")
  await waitFrame("Build the widget", "same: Second")
})
test("timeline selection scrolls into view and survives task detail navigation", async () => {
  const rowCount = 80
  await fixture(Array.from({ length: rowCount }, (_, index) => packet(`t${index}`, `Row ${index}`)))
  const harness = await renderDashboard()
  selectTimeline(harness)
  harness.run("tree.expand.right")
  // Up wraps directly to the final selectable task, not a chart heading.
  harness.run("plan.previous")
  await waitFrame("t9: Row 9")
  expect(selectedTimelineText()).toContain("t9: Row 9")
  harness.run("tree.expand.right")
  await waitFrame("Packet body Row 9", SUBTITLE)
  harness.run("tree.collapse")
  await waitFrame("t9: Row 9", "Packet body Row 9")
  expect(selectedTimelineText()).toContain("t9: Row 9")
})
test("run and stop availability follows the owner from every tree row kind", async () => {
  await fixture([packet("a", "Ash", "todo", { workstream: "Shared" })])
  const harness = await renderDashboard(WIDE_WIDTH, () => WIDE_WIDTH, true)
  function assertAvailability(stop: boolean) {
    expect(harness.enabled("run")).toBe(true)
    expect(harness.enabled("stop")).toBe(stop)
  }
  // Plan, Timeline, workstream, file, then back to the plan.
  assertAvailability(false)
  selectTimeline(harness)
  assertAvailability(false)
  harness.run("tree.expand.right")
  harness.run("plan.next")
  assertAvailability(false)
  harness.run("plan.next")
  assertAvailability(false)
  harness.run("tree.collapse")
  harness.run("tree.collapse")
  harness.run("tree.collapse")
  const directory = join(root, ".makina/factory", SLUG)
  await mkdir(directory, { recursive: true })
  await writeFile(
    join(directory, "state.json"),
    JSON.stringify({
      slug: SLUG,
      phase: "running",
      [INVOKING_SESSION_ID_KEY]: "running-session",
      planDir: join(root, "docs/plans", SLUG),
      baseBranch: DEFAULT_BASE_BRANCH,
      base: FIXTURE_BASE_OID,
      planBranch: "plan/widget",
      integrationWorktree: root,
      startedAt: 0,
      updatedAt: 0,
      tasks: {},
    } satisfies Checkpoint),
  )
  await writeFile(join(directory, "run.lock"), "running-session")
  harness.tick()
  await waitFrame("Execution: running")
  assertAvailability(true)
  selectTimeline(harness)
  assertAvailability(true)
  harness.run("plan.next") // Timeline expansion survives the plan collapse.
  assertAvailability(true)
  harness.run("plan.next")
  assertAvailability(true)
})
test("a live run with an unreadable checkpoint names the unreadable record, never a healthy run", async () => {
  await fixture([packet("a", "Ash")])
  const directory = join(root, ".makina/factory", SLUG)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, "state.json"), "{not json")
  // A fresh lock without a parsable owner pid reads as live.
  await writeFile(join(directory, "run.lock"), "running-session")
  await renderDashboard()
  const frame = await waitFrame("Execution: running · checkpoint unreadable:")
  expect(frame).toContain("checkpoint unreadable: the checkpoint is invalid")
  expect(frame).toContain("running · checkpoint unreadable")
})
