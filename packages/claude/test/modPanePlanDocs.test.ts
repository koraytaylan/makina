/**
 * The mod's plan tab: its documents read page by page through the command reply and held under their
 * digest, an unchanged digest costing one request, and the reads a change, a close or a newer read ends.
 */

import { afterEach, expect, spyOn, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { PLAN_SCOPE_DOCUMENT, planDirPath } from "@makina/core/planPaths.ts"
import { sha256Hex } from "@makina/core/sha256.ts"
import { withDashboardState } from "@makina/core/test/dashboardFixtures.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { within } from "@makina/core/test/timing.ts"
import { MOD_REQUEST_COMMAND_NAME } from "../src/commandCatalog.ts"
import { runHostCommand } from "../src/commands.ts"
import { PANE_PLAN_DOCS_CHANGED_TEXT, PANE_PLAN_DOCS_UNREADABLE_TEXT } from "../src/modPaneDocs.ts"
import {
  closeTaskDetail,
  openPlanDetail,
  openTaskDetail,
  paneLogState,
  paneTabKey,
  paneTaskKey,
  readOpenDetails,
  selectPaneTab,
} from "../src/modPaneLog.ts"
import { PANE_NOW_TAB } from "../src/paneDetailView.tsx"
import { forgetPaneHolder } from "./claudeDashboardPaneFixtures.ts"

const scratch = scratchDirectories("makina-mod-plan-docs-")

const PLAN = "0007-read-widget"

const TASK = "widget"

const LINE_COUNT = 300

/** The width of the filler each line of a fixture document carries. */
const FILLER_WIDTH = 80

/** The lines of the short document before and after the overlapping reads' rewrite. */
const OLDER_LINES = 3
const NEWER_LINES = 4

afterEach(forgetPaneHolder)

/** Writes the plan's one document of `count` lines, each numbered and long enough to fill several pages. */
async function writeDocument(root: string, count: number): Promise<void> {
  const directory = planDirPath(root, PLAN)
  await mkdir(directory, { recursive: true })
  const lines = Array.from({ length: count }, (_, index) => `${index} ${"d".repeat(FILLER_WIDTH)}`)
  await writeFile(join(directory, PLAN_SCOPE_DOCUMENT), lines.join("\n"))
}

/** The request outcome a page answer makes, served from the checkout `root` through the command reply and its cut. */
function engineRequest(root: string) {
  return async (args: string) => {
    const result = await runHostCommand(
      { projectDir: root, sessionId: "pane-plan-docs" },
      MOD_REQUEST_COMMAND_NAME,
      args,
    )
    if (result.ok) {
      return result
    }
    return { ok: false, text: result.message }
  }
}

/** What the mod holds for the plan tab of `PLAN`. */
function heldDocs() {
  return paneLogState().docs.get(paneTabKey({ plan: PLAN }))
}

test("the mod reads a plan's documents page by page, holds exactly their lines under a digest, and reads one page while they are unchanged", () =>
  withDashboardState(scratch, "read", async ({ root }) => {
    await writeDocument(root, LINE_COUNT)
    const served = engineRequest(root)
    let requests = 0
    const counted = (args: string) => {
      requests += 1
      return served(args)
    }
    openPlanDetail({ plan: PLAN })
    await readOpenDetails(counted)
    const read = heldDocs()
    expect(read).toMatchObject({ lines: { length: LINE_COUNT + 1 } })
    expect(typeof read === "object" && read.lines[0]).toEqual({ kind: "file", text: "PLAN.md" })
    expect(requests).toBeGreaterThan(2)
    const before = requests
    await readOpenDetails(counted)
    expect(requests - before).toBe(1)
    expect(heldDocs()).toBe(read)
  }))

test("a plan the engine does not list is held as no lines under the digest of none", () =>
  withDashboardState(scratch, "unlisted", async ({ root }) => {
    openPlanDetail({ plan: PLAN })
    await readOpenDetails(engineRequest(root))
    expect(heldDocs()).toEqual({ digest: sha256Hex(JSON.stringify([])), lines: [] })
  }))

test("documents that change between their pages are not drawn half old and half new, and the next refresh reads them again", () =>
  withDashboardState(scratch, "changed", async ({ root }) => {
    await writeDocument(root, LINE_COUNT)
    const served = engineRequest(root)
    let pages = 0
    const changing = async (args: string) => {
      pages += 1
      if (pages === 2) {
        await writeDocument(root, LINE_COUNT + 1)
      }
      return served(args)
    }
    openPlanDetail({ plan: PLAN })
    await readOpenDetails(changing)
    expect(heldDocs()).toBe(PANE_PLAN_DOCS_CHANGED_TEXT)
    await readOpenDetails(served)
    expect(heldDocs()).toMatchObject({ lines: { length: LINE_COUNT + 2 } })
  }))

test("a refused request and a page that is no page are held as their text", () =>
  withDashboardState(scratch, "failed", async ({ root }) => {
    openPlanDetail({ plan: PLAN })
    await readOpenDetails(() => Promise.resolve({ ok: false, text: "the engine refused" }))
    expect(heldDocs()).toBe("the engine refused")
    await readOpenDetails(() => Promise.resolve({ ok: true, text: "{not a page" }))
    expect(heldDocs()).toBe(PANE_PLAN_DOCS_UNREADABLE_TEXT)
    const wrongStart = JSON.stringify({ digest: sha256Hex("[]"), total: 1, start: 1, lines: [] })
    await readOpenDetails(() => Promise.resolve({ ok: true, text: wrongStart }))
    expect(heldDocs()).toBe(PANE_PLAN_DOCS_UNREADABLE_TEXT)
    await readOpenDetails(engineRequest(root))
    expect(heldDocs()).toMatchObject({ lines: [] })
  }))

test("a tab closed while its documents were read keeps nothing of them", () =>
  withDashboardState(scratch, "closed", async ({ root }) => {
    await writeDocument(root, LINE_COUNT)
    const served = engineRequest(root)
    const { promise: served1, resolve: markServed } = Promise.withResolvers<void>()
    const { promise: gate, resolve: release } = Promise.withResolvers<void>()
    const held = async (args: string) => {
      const outcome = await served(args)
      markServed()
      await gate
      return outcome
    }
    openPlanDetail({ plan: PLAN })
    const reading = readOpenDetails(held)
    await within(served1, "the first page")
    closeTaskDetail(paneTabKey({ plan: PLAN }))
    release()
    await within(reading, "the read")
    expect(paneLogState().docs.size).toBe(0)
    expect(paneLogState().tabs).toEqual([])
  }))

test("of two overlapping reads of an open plan, the one started later is held, whichever ends last", () =>
  withDashboardState(scratch, "overlap", async ({ root }) => {
    await writeDocument(root, OLDER_LINES)
    const served = engineRequest(root)
    const { promise: olderServed, resolve: markServed } = Promise.withResolvers<void>()
    const { promise: gate, resolve: release } = Promise.withResolvers<void>()
    const held = async (args: string) => {
      const outcome = await served(args)
      markServed()
      await gate
      return outcome
    }
    openPlanDetail({ plan: PLAN })
    const older = readOpenDetails(held)
    await within(olderServed, "the older read's page")
    await writeDocument(root, NEWER_LINES)
    await readOpenDetails(served)
    release()
    await within(older, "the older read")
    expect(heldDocs()).toMatchObject({ lines: { length: NEWER_LINES + 1 } })
  }))

test("a plan's tab is its own: open once, distinct from the plan's task tabs, and closing the active one returns to the Now tab", () => {
  const plan = { plan: PLAN }
  const task = { plan: PLAN, task: TASK }
  expect(paneTabKey(plan)).toBe(JSON.stringify([PLAN]))
  expect(paneTabKey(plan)).not.toBe(paneTaskKey(task))
  openPlanDetail(plan)
  openTaskDetail(task)
  openPlanDetail(plan)
  expect(paneLogState().tabs).toEqual([plan, task])
  expect(paneLogState().active).toBe(paneTabKey(plan))
  selectPaneTab(PANE_NOW_TAB)
  closeTaskDetail(paneTabKey(plan))
  expect(paneLogState().tabs).toEqual([task])
  expect(paneLogState().active).toBe(PANE_NOW_TAB)
  openPlanDetail(plan)
  closeTaskDetail(paneTabKey(plan))
  expect(paneLogState().active).toBe(PANE_NOW_TAB)
})

test("multi-page unchanged plan doc reads call loadDashboardPlan once at start=0", () =>
  withDashboardState(scratch, "multi-page-cache", async ({ root }) => {
    await writeDocument(root, LINE_COUNT)
    const dashboardModule = await import("@makina/core/dashboard.ts")
    const loadSpy = spyOn(dashboardModule, "loadDashboardPlan")
    try {
      openPlanDetail({ plan: PLAN })
      await readOpenDetails(engineRequest(root))
      expect(loadSpy).toHaveBeenCalledTimes(1)
    } finally {
      loadSpy.mockRestore()
    }
  }))

test("an open plan picks up a new document inside a previously empty nested folder", () =>
  withDashboardState(scratch, "nested-docs", async ({ root }) => {
    await writeDocument(root, OLDER_LINES)
    const folder = join(planDirPath(root, PLAN), "notes", "review")
    await mkdir(folder, { recursive: true })
    const served = engineRequest(root)
    openPlanDetail({ plan: PLAN })
    await readOpenDetails(served)
    expect(heldDocs()).toMatchObject({ lines: { length: OLDER_LINES + 1 } })
    await writeFile(join(folder, "decision.md"), "Review the updated scope.")
    await readOpenDetails(served)
    const updated = heldDocs()
    expect(typeof updated === "object" && updated.lines.slice(-2)).toEqual([
      { kind: "file", text: "notes/review/decision.md" },
      { kind: "text", text: "Review the updated scope." },
    ])
  }))
