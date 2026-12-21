import { expect, test } from "bun:test"
import { SUMMARY_COMMAND_NAME } from "@makina/core/commandText.ts"
import type { DashboardPlan } from "@makina/core/dashboardTypes.ts"
import type { DashboardWork } from "@makina/core/dashboardWork.ts"
import { MAX_COMMAND_TEXT_CHARS } from "../src/bridgeProtocol.ts"
import {
  dashboardSummaryPages,
  MAX_PLAN_TITLE_CHARACTERS,
  NO_PLANS_TEXT,
} from "../src/dashboardSummary.ts"
import {
  approvalView,
  failedView,
  gatesView,
  implementingView,
  readingView,
  watchingView,
} from "./claudePaneNowScenes.ts"

/** Plans in the paged checkout: enough that their summary lines need more than one reply. */
const PAGED_PLAN_COUNT = 60
/** Width of the zero-padded plan number at the start of each paged slug. */
const SLUG_NUMBER_WIDTH = 4
/** Title width of each paged plan, past the title bound so every title is cut. */
const PAGED_TITLE_WIDTH = 100
/** The footer of the last page: the plans it shows, out of the checkout's total. */
const LAST_PAGE_FOOTER = new RegExp(
  `Plans \\d+-${PAGED_PLAN_COUNT} of ${PAGED_PLAN_COUNT} shown\\.$`,
  "u",
)

/** Work items in the paged tracker listing, each with a title wide enough that they need more than one reply. */
const WORK_ITEMS = 40
/** The lines a small tracker listing adds: its heading and two items. */
const WORK_LINES = 3
const WORK_TITLE_WIDTH = 110
/** The footer of the last work page. */
const WORK_FOOTER = new RegExp(`Work \\d+-${WORK_ITEMS} of ${WORK_ITEMS} shown\\.$`, "u")

/** The lines the header takes under an idle view: its state word and the idle headline. */
const HEADER_LINES = 2
/** The lines of a watching summary the test reads: the state word, the headline and the two lines of the watch. */
const WATCHING_HEAD_LINES = 4

/** A plan record with the given title and extra fields, every other field idle. */
function plan(slug: string, title: string, extra: Partial<DashboardPlan> = {}): DashboardPlan {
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
    ...extra,
  }
}

/** The lines of every page, in order. */
function linesOfPages(pages: readonly string[]): string[] {
  return pages.flatMap((page) => page.split("\n"))
}

/** Whether every page fits one command reply. */
function pagesFit(pages: readonly string[]): boolean {
  return pages.every((page) => page.length <= MAX_COMMAND_TEXT_CHARS)
}

test("a long plan title is cut inside its own line, and every plan keeps a line of its own", () => {
  const long = "T".repeat(MAX_COMMAND_TEXT_CHARS)
  const plans = [
    plan("0001-a", long),
    plan("0002-b", "short"),
    plan("0003-c", "short"),
    plan("0004-d", long),
  ]
  const pages = dashboardSummaryPages(plans)
  expect(pagesFit(pages)).toBe(true)
  const lines = linesOfPages(pages)
  expect(lines).toHaveLength(plans.length + HEADER_LINES)
  for (const { slug } of plans) {
    expect(lines.filter((line) => line.startsWith(`${slug} (`))).toHaveLength(1)
  }
  expect(lines[HEADER_LINES]).not.toContain("T".repeat(MAX_PLAN_TITLE_CHARACTERS + 1))
})

test("a checkout too large for one reply is paged, and every plan keeps its line across the pages", () => {
  const plans = Array.from({ length: PAGED_PLAN_COUNT }, (_, index) =>
    plan(
      `${String(index + 1).padStart(SLUG_NUMBER_WIDTH, "0")}-plan`,
      `Plan ${index + 1} ${"w".repeat(PAGED_TITLE_WIDTH)}`,
    ),
  )
  const pages = dashboardSummaryPages(plans)
  expect(pages.length).toBeGreaterThan(1)
  expect(pagesFit(pages)).toBe(true)
  const lines = linesOfPages(pages)
  for (const { slug } of plans) {
    expect(lines.filter((line) => line.startsWith(`${slug} (`))).toHaveLength(1)
  }
  expect(pages[0]).toContain(`run /${SUMMARY_COMMAND_NAME} 2 for the next page.`)
  expect(pages.at(-1)).toMatch(LAST_PAGE_FOOTER)
})

test("following the next page across watch changes neither skips nor repeats a plan", () => {
  const plans = Array.from({ length: PAGED_PLAN_COUNT }, (_, index) =>
    plan(
      `${String(index + 1).padStart(SLUG_NUMBER_WIDTH, "0")}-plan`,
      "Improve the shared workflow for developers",
    ),
  )
  const watching = dashboardSummaryPages(plans, undefined, watchingView())
  const idle = dashboardSummaryPages(plans)
  expect(watching.length).toBeGreaterThan(1)
  expect(watching[0]).toContain("next look")
  expect(idle[0]).not.toContain("next look")
  const rows = (pages: string[]) => linesOfPages(pages).filter((line) => line.includes("-plan ("))
  expect(rows([watching[0], ...idle.slice(1)])).toEqual(rows(idle))
  expect(rows([idle[0], ...watching.slice(1)])).toEqual(rows(watching))
})

test("a checkout that fits one reply is a single page with no footer", () => {
  const pages = dashboardSummaryPages([plan("0001-a", "A"), plan("0002-b", "B")])
  expect(pages).toHaveLength(1)
  expect(pages[0]).not.toContain("shown")
})

test("a plan whose slug alone exceeds the reply bound is bounded, so every page still fits", () => {
  const pages = dashboardSummaryPages([
    plan("s".repeat(MAX_COMMAND_TEXT_CHARS), "A"),
    plan("0002-b", "B"),
  ])
  expect(pagesFit(pages)).toBe(true)
  expect(linesOfPages(pages).some((line) => line.startsWith("0002-b ("))).toBe(true)
})

test("control characters in a plan's title or unreadable state keep its summary line on one printable line", () => {
  const [page = ""] = dashboardSummaryPages([
    plan("0001-a", "A\u001bB", { readError: "bad\nread" }),
  ])
  expect(page.split("\n")).toEqual([
    "idle; 1 plan.",
    "Nothing is running.",
    "0001-a (A B): Ready; run not started; progress 0/1; unreadable: bad read",
  ])
})

test("an unreadable checkpoint's error is shown translated and bounded, never as a raw refusal", () => {
  const cause = `refused: invalid factory checkpoint at /repo/.makina/factory/0001-a/state.json: ${"x".repeat(MAX_COMMAND_TEXT_CHARS)}`
  const [line] = dashboardSummaryPages([plan("0001-a", "A", { checkpointError: cause })])
  expect(line).toContain("unreadable state: invalid factory checkpoint at /repo/")
  expect(line).not.toContain("refused:")
  expect(line.length).toBeLessThan(cause.length)
})

/** The work a Jira tracker lists, for the summary's work lines. */
function jiraWork(count: number, titleWidth = 1): DashboardWork {
  return {
    service: "Jira",
    selection: "Jira items the filter admits",
    items: Array.from({ length: count }, (_, index) => ({
      key: `ABC-${index + 1}`,
      title: "w".repeat(titleWidth),
      url: "https://x.test",
      state: "available" as const,
    })),
    more: 0,
  }
}

test("the tracker's work follows the plans on the same page when both fit, one line per item", () => {
  const pages = dashboardSummaryPages([plan("0001-a", "A")], jiraWork(2))
  expect(pages).toHaveLength(1)
  expect(pages[0]?.split("\n").slice(-WORK_LINES)).toEqual([
    "Work from Jira: Jira items the filter admits",
    "ABC-1 · available · w",
    "ABC-2 · available · w",
  ])
  expect(dashboardSummaryPages([], jiraWork(1))[0]).toStartWith(
    "idle; 0 plans.\nNothing is running.\nWork from Jira",
  )
  expect(dashboardSummaryPages([])).toEqual([NO_PLANS_TEXT])
})

test("a tracker's work too long for one reply is paged under its own heading after the plans, and every page fits", () => {
  const pages = dashboardSummaryPages([plan("0001-a", "A")], jiraWork(WORK_ITEMS, WORK_TITLE_WIDTH))
  expect(pages.length).toBeGreaterThan(1)
  expect(pagesFit(pages)).toBe(true)
  const last = pages.at(-1) ?? ""
  expect(last).toStartWith("idle; 1 plan.\nNothing is running.\nWork from Jira")
  expect(last).toMatch(WORK_FOOTER)
  expect(linesOfPages(pages).filter((line) => line.startsWith("ABC-"))).toHaveLength(WORK_ITEMS)
})

test("the header opens with the view's state word, and a line for each block of work under way", () => {
  const plans = [plan("0001-a", "A")]
  const [reading = ""] = dashboardSummaryPages(plans, undefined, readingView())
  expect(reading.split("\n").slice(0, 2)).toEqual([
    "working; 1 plan.",
    "#128 Usage chart · read · 0 of 4 sub-items read · 2 reading · 1 left out",
  ])
  const [approval = ""] = dashboardSummaryPages(plans, undefined, approvalView())
  expect(approval.split("\n").slice(0, 2)).toEqual([
    "needs you; 1 plan.",
    "#128 Issue 128 · approve · the item is read into 2 tasks",
  ])
  const [implementing = ""] = dashboardSummaryPages(plans, undefined, implementingView())
  expect(implementing.split("\n").slice(0, 2)).toEqual([
    "working; 1 plan.",
    "Plan 0001-a · implement · 1 of 5 tasks landed · 3 running",
  ])
  const [gates = ""] = dashboardSummaryPages(plans, undefined, gatesView())
  expect(gates.split("\n")[1]).toBe("Plan 0001-a · gates · 1 of 2 passed · 1 being corrected")
  const [failed = ""] = dashboardSummaryPages(plans, undefined, failedView())
  expect(failed.split("\n").slice(0, 2)).toEqual([
    "needs you; 1 plan.",
    "Plan 0001-a · implement · Resume it, or retry the failed task.",
  ])
})

test("nothing running under a watch says what the watch does, and a reading with no plan yet is still told", () => {
  const [watching = ""] = dashboardSummaryPages([plan("0001-a", "A")], undefined, watchingView())
  expect(watching.split("\n").slice(0, WATCHING_HEAD_LINES)).toEqual([
    "watching; 1 plan.",
    "Nothing is running.",
    "Watching GitHub issues of owner/name labeled makina · waiting for work · next look in 42s",
    "Last: read #128",
  ])
  const [bare] = dashboardSummaryPages([], undefined, readingView())
  expect(bare).toStartWith("working; 0 plans.\n#128 Usage chart")
})

test("every tracker-only page keeps the watch and failed reads even without a plan", () => {
  const cause = "the approvals under way cannot be read"
  const view = { ...watchingView(), failures: [cause] }
  const pages = dashboardSummaryPages([], jiraWork(WORK_ITEMS, WORK_TITLE_WIDTH), view)
  expect(pages.length).toBeGreaterThan(1)
  expect(pagesFit(pages)).toBe(true)
  for (const page of pages) {
    expect(page).toStartWith("watching; 0 plans.")
    expect(page).toContain("next look in 42s")
    expect(page).toContain(cause)
  }
  expect(linesOfPages(pages).filter((line) => line.startsWith("ABC-"))).toHaveLength(WORK_ITEMS)
  expect(dashboardSummaryPages([], undefined, watchingView())[0]).toContain("next look in 42s")
})
