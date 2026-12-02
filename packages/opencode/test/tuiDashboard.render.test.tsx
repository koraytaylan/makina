import { afterEach, expect, test } from "bun:test"
import { rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  disposeDashboardHarness,
  fixture,
  packet,
  renderDashboard,
  root,
  SLUG,
  WIDE_WIDTH,
  waitFrame,
} from "./tuiDashboardHarness.tsx"
import {
  FLAT_TIMELINE_OCCURRENCES,
  FOOTER,
  occurrences,
  SUBTITLE,
  selectTimeline,
  servePlans,
} from "./tuiDashboardHelpers1.tsx"

afterEach(disposeDashboardHarness)

test("Left closes only an already-collapsed sidebar plan", async () => {
  await fixture([packet("a", "Ash")])
  const harness = await renderDashboard()
  harness.run("tree.collapse")
  expect(harness.onClose).toHaveBeenCalledTimes(1)
  harness.onClose.mockClear()
  harness.run("tree.expand.right")
  harness.run("tree.collapse")
  await waitFrame("▸ 0001-widget", "Timeline")
  expect(harness.onClose).not.toHaveBeenCalled()
  harness.run("tree.collapse")
  expect(harness.onClose).toHaveBeenCalledTimes(1)
})
test("Left on an empty dashboard closes it as the footer advertises", async () => {
  await fixture()
  await rm(join(root, "docs"), { recursive: true, force: true })
  const harness = await renderDashboard(WIDE_WIDTH, () => WIDE_WIDTH, false, "No plans found")
  harness.run("tree.collapse")
  expect(harness.onClose).toHaveBeenCalledTimes(1)
})
test("sidebar Tasks expands through workstreams to exact packets and collapses one level at a time", async () => {
  await fixture([
    packet("a", "Ash", "done", { workstream: "Build" }),
    packet("b", "Bee", "in_progress", { workstream: "Build" }),
    packet("c", "Cat", "failed"),
  ])
  const harness = await renderDashboard()
  selectTimeline(harness)
  harness.run("plan.next")
  harness.run("tree.expand.right")
  harness.run("plan.next")
  await waitFrame("▸ Build")
  harness.run("tree.expand.right")
  harness.run("plan.next")
  let frame = await waitFrame(["a: Ash", "b: Bee", "✓ done", "▶ processing", "Packet body Ash"])
  expect(frame).not.toContain(SUBTITLE)
  expect(frame).not.toContain("c: Cat") // Fallback workstream remains collapsed.
  harness.run("tree.expand.right") // Packet detail focus.
  expect(harness.enabled("plan.next")).toBe(false)
  harness.run("tree.collapse") // Back to the sidebar task.
  harness.run("tree.collapse") // Collapse and select Build.
  frame = await waitFrame("▸ Build", "Packet body Ash")
  expect(frame).not.toContain("Packet body Ash")
  harness.run("tree.collapse") // Tasks root.
  harness.run("tree.collapse") // Collapse Tasks.
  await waitFrame("▸ Tasks", "▸ Build")
  harness.run("tree.collapse") // Plan.
  harness.run("tree.collapse") // Collapse plan, but do not close.
  await waitFrame("▸ 0001-widget", "Timeline")
  expect(harness.onClose).not.toHaveBeenCalled()
  harness.run("tree.collapse")
  expect(harness.onClose).toHaveBeenCalledTimes(1)
})
test("sidebar and chart timeline expose readable statuses for every task state", async () => {
  await fixture([
    packet("a", "Todo"),
    packet("b", "Active", "in_progress"),
    packet("c", "Review", "in_review"),
    packet("d", "Done", "done"),
    packet("e", "Failed", "failed"),
    packet("f", "Unknown", "invalid"),
  ])
  const harness = await renderDashboard()
  selectTimeline(harness)
  const statuses = ["○ todo", "▶ processing", "◇ review", "✓ done", "✗ failed", "? unknown"]
  await waitFrame(statuses)
  harness.run("plan.next") // Tasks root.
  harness.run("tree.expand.right")
  harness.run("plan.next") // No workstream.
  harness.run("tree.expand.right")
  harness.run("plan.next") // First task.
  const frame = await waitFrame([...statuses, "Packet body Todo"])
  expect(frame).not.toContain(SUBTITLE)
  for (const status of statuses) {
    expect(occurrences(frame, status)).toBe(1)
  }
})
test("legacy gated packets stay visible, read as gated and reconcile every task count", async () => {
  await fixture([packet("a", "Ash"), packet("g", "Gate", "todo", { gated: true })])
  const harness = await renderDashboard()
  selectTimeline(harness)
  let frame = await waitFrame(["Timeline", "2 tasks (1 gated)", "⊘ gated", "g: Gate (gated)"])
  expect(occurrences(frame, "○ todo")).toBe(1) // Only the runnable packet reads as todo.
  harness.run("plan.next") // Tasks root.
  harness.run("tree.expand.right")
  harness.run("plan.next") // No workstream.
  harness.run("tree.expand.right")
  frame = await waitFrame(["No workstream", "- ⊘ gated · g: Gate (gated)"])
  const reconciledRows = ["Timeline", "Tasks", "No workstream"]
  expect(occurrences(frame, "2 tasks (1 gated)")).toBe(reconciledRows.length)
  harness.run("plan.next") // First task leaf.
  harness.run("plan.next") // Gated task leaf.
  frame = await waitFrame("Packet body Gate")
  expect(frame).toContain("g: Gate (gated)")
  expect(frame).toContain("⊘ gated")
})
test("dashboard markdown renders using the active OpenTUI runtime", async () => {
  const plan = await fixture()
  const harness = await renderDashboard()
  const frame = await waitFrame("Build the widget")
  expect(frame).toContain("Widget")
  expect(frame).toContain(SLUG)
  for (const absent of ["Tasks", SUBTITLE, "W1", "No task packets found."]) {
    expect(frame).not.toContain(absent)
  }
  for (const value of [
    "Plan:",
    "Status: todo",
    "Execution:",
    "Progress:",
    "Ready",
    "Outcome:",
    "Visible",
    "Scope",
  ]) {
    expect(frame).toContain(value)
  }
  expect(frame).toContain(FOOTER)
  await writeFile(join(plan, "PLAN.md"), " \n")
  await writeFile(join(plan, "STATUS.md"), "")
  harness.tick()
  const fallback = await waitFrame(
    ["No PLAN.md available.", "Status: —", "Progress: —"],
    "Outcome:",
  )
  expect(fallback).toContain("Execution: not started")
  expect(fallback).not.toContain("Widget")
  selectTimeline(harness)
  harness.run("plan.next")
  harness.run("plan.next")
  harness.run("plan.next")
  const emptyFile = await waitFrame("This file is empty.", "Scope")
  expect(emptyFile).not.toContain(SUBTITLE)
  expect(emptyFile).not.toContain("Execution:")
})
test("unreadable plan documents are named in the detail and never shown as empty", async () => {
  await fixture()
  const cause = "EACCES: permission denied"
  await servePlans((plans) =>
    plans.map((plan) => ({
      ...plan,
      readError: `plan files unreadable: PLAN.md: ${cause}`,
      files: plan.files.map((document) => {
        if (document.path === "PLAN.md") {
          return { ...document, content: "", unreadable: cause }
        }
        return document
      }),
    })),
  )
  const harness = await renderDashboard()
  const detail = await waitFrame("Unreadable: plan files unreadable: PLAN.md")
  expect(detail).toContain("Execution: not started · plan files unreadable")
  selectTimeline(harness)
  harness.run("plan.next")
  harness.run("plan.next")
  const file = await waitFrame(`This file could not be read: ${cause}`)
  expect(file).not.toContain("This file is empty.")
})
test("Timeline first child renders six glyphs and waves without overview content", async () => {
  await fixture([
    packet("a", "Alpha", "todo"),
    packet("b", "Beta", "in_progress", { dependencies: ["a"] }),
    packet("c", "Gamma", "in_review", { dependencies: ["b"] }),
    packet("d", "Delta", "done", { dependencies: ["c"] }),
    packet("e", "Epsilon", "failed", { dependencies: ["d"] }),
    packet("f", "Zeta", "invalid", { dependencies: ["e"] }),
  ])
  const harness = await renderDashboard()
  const overview = await waitFrame("Build the widget")
  for (const absent of ["Tasks", SUBTITLE, "W1", "No task packets found."]) {
    expect(overview).not.toContain(absent)
  }
  selectTimeline(harness)
  const frame = await waitFrame([SUBTITLE, "f: Zeta"], "Outcome:")
  const ordered = [
    "Timeline",
    SUBTITLE,
    "W1",
    "W2",
    "W3",
    "W4",
    "W5",
    "W6",
    "a: Alpha",
    "b: Beta",
    "c: Gamma",
    "d: Delta",
    "e: Epsilon",
    "f: Zeta",
  ]
  let previous = -1
  for (const value of ordered) {
    const position = frame.indexOf(value, previous + 1)
    expect(position).toBeGreaterThan(previous)
    previous = position
  }
  for (const absent of ["Scope", "Build the widget", "Outcome:", "Execution:", "Progress:"]) {
    expect(frame).not.toContain(absent)
  }
  expect(frame.indexOf("Timeline")).toBeLessThan(frame.indexOf("PLAN.md"))
  expect(frame).toContain("6 tasks")
  expect(occurrences(frame, "Timeline")).toBe(FLAT_TIMELINE_OCCURRENCES)
  for (const glyph of ["░", "▓", "▒", "█", "×", "?"]) {
    expect(frame).toContain(glyph)
  }
  for (const label of ["a: Alpha", "b: Beta", "c: Gamma", "d: Delta", "e: Epsilon", "f: Zeta"]) {
    expect(occurrences(frame, label)).toBe(1)
  }
})
