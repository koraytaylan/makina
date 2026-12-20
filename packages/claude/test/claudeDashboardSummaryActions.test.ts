/** The commands behind the Now view's buttons, as the headless summary lines them. */
import { expect, test } from "bun:test"
import type { DashboardPlan } from "@makina/core/dashboardTypes.ts"
import { MAX_NOW_BLOCKS, MAX_NOW_FAILURES } from "@makina/core/nowViewBounds.ts"
import type { NowAction, NowBlock, NowView } from "@makina/core/nowViewTypes.ts"
import { inputs, NOW, record } from "@makina/core/test/nowViewFixture.ts"
import { MAX_COMMAND_TEXT_CHARS } from "../src/bridgeProtocol.ts"
import { dashboardSummaryPages } from "../src/dashboardSummary.ts"
import { MAX_ACTION_LINE_CHARACTERS, MAX_SUMMARY_ACTION_LINES } from "../src/summaryActions.ts"
import { viewOf } from "./claudePaneNowLayout.ts"
import {
  approvalView,
  failedView,
  implementingView,
  readingView,
  waitingView,
  watchingView,
} from "./claudePaneNowScenes.ts"

/** Plans in the paged checkout: enough that their summary lines need more than one reply. */
const PAGED_PLAN_COUNT = 60
/** Width of the zero-padded plan number at the start of each paged slug. */
const SLUG_NUMBER_WIDTH = 4
/** Title width of each paged plan, past the title bound so every title is cut. */
const PAGED_TITLE_WIDTH = 100

/** A plan record with the given title, every other field idle. */
function plan(slug: string, title: string): DashboardPlan {
  return {
    slug,
    title,
    status: "Ready",
    progress: "0/1",
    outcome: "",
    scope: "",
    tasks: [],
    files: [],
    staged: false,
    execution: "not started",
  }
}

/** Whether every page fits one command reply. */
function pagesFit(pages: readonly string[]): boolean {
  return pages.every((page) => page.length <= MAX_COMMAND_TEXT_CHARS)
}

test("a block's line is followed by one indented line for each command its first card and the block offer", () => {
  const plans = [plan("0001-a", "A")]
  const opening = (view: NowView, expected: readonly unknown[]) =>
    dashboardSummaryPages(plans, undefined, view)[0]?.split("\n").slice(0, expected.length)
  const approval = [
    "needs you; 1 plan.",
    "#128 Issue 128 · approve · the item is read into 2 tasks",
    "  → /makina-approve plans/usage",
  ]
  expect(opening(approvalView(), approval)).toEqual(approval)
  const failed = [
    "needs you; 1 plan.",
    "Plan 0001-a · implement · Resume it, or retry the failed task.",
    "  → /makina-implement 0001-a",
    "  → /makina-retry-task 0001-a t4",
  ]
  expect(opening(failedView(), failed)).toEqual(failed)
  const implementing = [
    "working; 1 plan.",
    "Plan 0001-a · implement · 1 of 5 tasks landed · 3 running",
    "  → /makina-stop-plan 0001-a",
  ]
  expect(opening(implementingView(), implementing)).toEqual(implementing)
  const reading = [
    "working; 1 plan.",
    "#128 Usage chart · read · 0 of 4 sub-items read · 2 reading · 1 left out",
    expect.not.stringContaining("→"),
  ]
  expect(opening(readingView(), reading)).toEqual(reading)
})

test("an action that opens a view, and one the block and its card both offer, give no line or one line", () => {
  const [first] = approvalView().blocks
  const duplicate: NowAction = { kind: "stop", label: "stop", primary: false, plan: "0001-a" }
  const view: NowView = {
    ...approvalView(),
    blocks: [{ ...(first as NowBlock), actions: [duplicate, duplicate] }],
  }
  const [page = ""] = dashboardSummaryPages([], undefined, view)
  expect(page.split("\n").filter((line) => line.includes("→"))).toEqual([
    "  → /makina-approve plans/usage",
    "  → /makina-stop-plan 0001-a",
  ])
})

test("a quiet row that offers a command is listed with its commands, and a row that offers none is not", () => {
  const [page = ""] = dashboardSummaryPages([plan("0001-a", "A")], undefined, waitingView())
  const listed = [
    "idle; 1 plan.",
    "Nothing is running.",
    "The watch is off.",
    "#5 Issue 5 · its reading was interrupted",
    "  → /makina-implement 5",
    "#6 Issue 6 · its approval is not recorded yet",
    "  → /makina-implement 6",
    "0001-a · request #41 · 10m",
    "  → /makina-implement 0001-a",
  ]
  expect(page.split("\n").slice(0, listed.length)).toEqual(listed)
  const watched = viewOf(
    inputs({
      intake: [record("5", { state: "planning" })],
      watch: { kind: "on", since: NOW },
    }),
  )
  const [quiet = ""] = dashboardSummaryPages([], undefined, watched)
  expect(quiet).not.toContain("→")
  expect(quiet).not.toContain("Issue 5")
})

test("the commands under the blocks and rows stay within a line and a count bound, so every page of a large checkout still fits", () => {
  const [first] = failedView().blocks
  const long = "p".repeat(MAX_COMMAND_TEXT_CHARS)
  const actions: NowAction[] = Array.from({ length: 4 }, (_, index) => ({
    kind: "retry",
    label: "retry",
    primary: false,
    plan: long,
    task: `t${index}`,
  }))
  const blocks = Array.from({ length: MAX_NOW_BLOCKS }, (_, index) => ({
    ...(first as NowBlock),
    id: `block-${index}`,
    sentence: long,
    actions,
  }))
  const plans = Array.from({ length: PAGED_PLAN_COUNT }, (_, index) =>
    plan(`${String(index).padStart(SLUG_NUMBER_WIDTH, "0")}-x`, "T".repeat(PAGED_TITLE_WIDTH)),
  )
  const pages = dashboardSummaryPages(plans, undefined, { ...failedView(), blocks })
  expect(pagesFit(pages)).toBe(true)
  const failures = Array.from(
    { length: MAX_NOW_FAILURES },
    (_, index) => `failure ${index} ${long}`,
  )
  const crowded = dashboardSummaryPages(plans, undefined, {
    ...failedView(),
    blocks,
    failures,
    watch: watchingView().watch,
  })
  expect(pagesFit(crowded)).toBe(true)
  for (const page of crowded) {
    expect(page).toContain("next look in 42s")
    expect(page.match(/failure \d/gu)).toHaveLength(MAX_NOW_FAILURES)
  }
  const arrows = (pages[0] ?? "").split("\n").filter((line) => line.includes("→"))
  expect(arrows.length).toBeGreaterThan(0)
  expect(arrows.length).toBeLessThanOrEqual(MAX_SUMMARY_ACTION_LINES)
  expect(Math.max(...arrows.map((line) => line.length))).toBeLessThanOrEqual(
    MAX_ACTION_LINE_CHARACTERS,
  )
})
