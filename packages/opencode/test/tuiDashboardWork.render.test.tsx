/** The tracker's work on the OpenCode dashboard: a header note, a page the `w` key opens, and the tracker's text kept inert. */
import { afterEach, expect, spyOn, test } from "bun:test"
import type { DashboardWork } from "@makina/core/dashboardWork.ts"
import { MAX_SERVICE_PAGES } from "@makina/core/httpClient.ts"
import { workHeaderNote, workMarkdown } from "../src/tuiDashboardWork.ts"
import {
  disposeDashboardHarness,
  fixture,
  packet,
  renderDashboard,
  waitFrame,
} from "./tuiDashboardHarness.tsx"
import { settle } from "./tuiDashboardHelpers1.tsx"

afterEach(disposeDashboardHarness)

const WORK: DashboardWork = {
  service: "Jira",
  selection: 'Jira items the filter "project = ABC" admits',
  items: [
    { key: "ABC-1", title: "Add a *widget*", url: "https://x.test/ABC-1", state: "ready" },
    {
      key: "ABC-2",
      title: "[click](https://evil.test)",
      url: "https://x.test/ABC-2",
      state: "blocked",
      cause: "a sub-issue is not selected",
    },
    { key: "ABC-3", title: "Later", url: "https://x.test/ABC-3", state: "available" },
  ],
  more: 1,
}

/** Serve `work` for every dashboard load. */
async function serveWork(work: DashboardWork | undefined) {
  const module = await import("@makina/core/dashboardWork.ts")
  spyOn(module, "loadDashboardWork").mockImplementation(() => Promise.resolve(work))
}

test("the header names the tracker's work, and w shows its items with where makina has each", async () => {
  await fixture([packet("a", "Ash")])
  await serveWork(WORK)
  const harness = await renderDashboard()
  await waitFrame("Jira: 4 items")
  await waitFrame("w tracker work")
  expect(harness.enabled("work")).toBe(true)
  harness.run("work")
  await waitFrame("Work from Jira")
  await waitFrame("ABC-1")
  await waitFrame("blocked")
  harness.run("work")
  await settle()
  await waitFrame("Execution:")
})

test("a checkout whose plans are the source has no work key and no header note", async () => {
  await fixture([packet("a", "Ash")])
  await serveWork(undefined)
  const harness = await renderDashboard()
  expect(harness.enabled("work")).toBe(false)
})

test("a tracker's text reaches the page as plain words, never as markdown syntax or a link", () => {
  const page = workMarkdown(WORK)
  expect(page).toContain("Add a \\*widget\\*")
  expect(page).toContain("\\[click\\]\\(https://evil\\.test\\)")
  expect(page).toContain("- **ABC\\-1** · ready")
  expect(page).toContain("+1 more in Jira")
  expect(page).toContain("a sub\\-issue is not selected")
})

test("a tracker that cannot be read is said in the header and the page, and the plans source has none", () => {
  const unread: DashboardWork = { ...WORK, items: [], more: 0, error: "the token is not set" }
  expect(workHeaderNote(unread)).toBe("Jira: unreadable")
  expect(workMarkdown(unread)).toContain("Cannot read Jira in full")
  expect(workHeaderNote(undefined)).toBe("")
  expect(workMarkdown(undefined)).toContain("approved plans")
  expect(workMarkdown({ ...WORK, items: [], more: 0 })).toContain("No open items match")
})

test("a capped tracker listing identifies the next unchecked page and qualifies its count, even when no items are listed", () => {
  const nextPage = MAX_SERVICE_PAGES + 1
  const partial = { ...WORK, nextPage }
  expect(workHeaderNote(partial)).toBe("Jira: 4 known items")
  expect(workMarkdown(partial)).toContain("+1 more known in Jira")
  const empty = { ...partial, items: [], more: 0 }
  expect(workHeaderNote(empty)).toBe("Jira: 0 known items")
  expect(workMarkdown(empty)).toContain(`Page ${nextPage} and later are unchecked`)
  expect(workMarkdown(empty)).not.toContain("No open items match")
})

test("toggling w hides plan scope and timeline details while tracker work is displayed", async () => {
  await fixture([packet("a", "Ash")])
  await serveWork(WORK)
  const harness = await renderDashboard()
  await waitFrame("Build the widget.")
  harness.run("work")
  const workFrame = await waitFrame("Work from Jira")
  expect(workFrame).not.toContain("Build the widget.")
})

test("navigation keys do not enter timeline browsing while tracker work is shown", async () => {
  await fixture([packet("a", "Ash")])
  await serveWork(WORK)
  const harness = await renderDashboard()
  await waitFrame("0001-widget")
  harness.run("work")
  await waitFrame("Work from Jira")
  harness.run("pane")
  await settle()
  harness.run("tree.collapse")
  await settle()
  const frame = await waitFrame("Work from Jira")
  expect(frame).not.toContain("Build the widget.")
})
