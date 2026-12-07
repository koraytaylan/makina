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
  expect(lines).toHaveLength(plans.length + 1)
  for (const { slug } of plans) {
    expect(lines.filter((line) => line.startsWith(`${slug} (`))).toHaveLength(1)
  }
  expect(lines[1]).not.toContain("T".repeat(MAX_PLAN_TITLE_CHARACTERS + 1))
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
    expect.any(String),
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
    "idle; no run is live; 0 plans.\nWork from Jira",
  )
  expect(dashboardSummaryPages([])).toEqual([NO_PLANS_TEXT])
})

test("a tracker's work too long for one reply is paged under its own heading after the plans, and every page fits", () => {
  const pages = dashboardSummaryPages([plan("0001-a", "A")], jiraWork(WORK_ITEMS, WORK_TITLE_WIDTH))
  expect(pages.length).toBeGreaterThan(1)
  expect(pagesFit(pages)).toBe(true)
  const last = pages.at(-1) ?? ""
  expect(last).toStartWith("Work from Jira")
  expect(last).toMatch(WORK_FOOTER)
  expect(linesOfPages(pages).filter((line) => line.startsWith("ABC-"))).toHaveLength(WORK_ITEMS)
})
