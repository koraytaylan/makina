/** The pane's work section: the tracker's items as rows, bounded, fitted to one reply and parsed whole or refused. */
import { expect, test } from "bun:test"
import type { DashboardWork } from "@makina/core/dashboardWork.ts"
import { MAX_COMMAND_TEXT_CHARS } from "../src/bridgeProtocol.ts"
import { dashboardPaneModel } from "../src/dashboardPane.ts"
import { dashboardPaneTree } from "../src/dashboardPaneView.tsx"
import { PANE_TEXT_CHARACTERS } from "../src/paneFields.ts"
import { encodePaneModel, parsePaneModel } from "../src/paneModel.ts"
import { MAX_PANE_WORK_ROWS } from "../src/paneWorkModel.ts"
import {
  dashboardTask,
  modelJsonWith,
  paneHead,
  planFixture,
} from "./claudeDashboardPaneFixtures.ts"
import { drawnText, RECORDING_ELEMENTS } from "./claudeModUiHarness.ts"

/** The length of the over-long titles the bound tests build. */
const LONG_TEXT_LENGTH = 400
/** Items past the section's cap. */
const EXTRA_ITEMS = 3
/** Items the tracker holds beyond the ones listed. */
const LEFT_OUT = 2
const OVERFLOW = /^\+\d+ more$/u

/** A pane model as JSON with one field replaced. */
function withField(field: string, value: unknown): string {
  return modelJsonWith(field, value, planFixture({ tasks: [dashboardTask()] }))
}

/** The work the dashboard loads from a Jira tracker with the given items. */
function jiraWork(items: DashboardWork["items"], more = 0, error?: string): DashboardWork {
  return {
    service: "Jira",
    selection: 'Jira items the filter "project = ABC" admits',
    items,
    more,
    ...(error !== undefined && { error }),
  }
}

test("the tracker's work is a section titled by the tracker, each item a row with where makina has it", () => {
  const work = jiraWork(
    [
      { key: "ABC-1", title: "Add a widget", url: "https://x.test/ABC-1", state: "ready" },
      {
        key: "ABC-2",
        title: "Fix\nthe gadget",
        url: "https://x.test/ABC-2",
        state: "blocked",
        cause: "a sub-issue is not selected",
      },
      { key: "ABC-3", title: "Later", url: "https://x.test/ABC-3", state: "available" },
    ],
    LEFT_OUT,
  )
  const model = dashboardPaneModel([], { work })
  expect(model.work).toEqual({
    title: 'Jira: Jira items the filter "project = ABC" admits',
    rows: [
      "ABC-1 · ready · Add a widget",
      "ABC-2 · blocked · Fix the gadget (a sub-issue is not selected)",
      "ABC-3 · available · Later",
      `+${LEFT_OUT} more in Jira`,
    ],
  })
  expect(parsePaneModel(encodePaneModel(model))).toEqual(paneHead(model))
})

test("a tracker that cannot be read, or selects nothing, is said in the work section", () => {
  const unread = dashboardPaneModel([], { work: jiraWork([], 0, "the token is not set") })
  expect(unread.work.rows).toEqual(["Cannot read Jira in full: the token is not set"])
  const empty = dashboardPaneModel([], { work: jiraWork([]) })
  expect(empty.work.rows).toEqual(["No open Jira items match the settings."])
})

test("work rows past the section's cap are counted, and are dropped before the tasks to fit the reply", () => {
  const items = Array.from({ length: MAX_PANE_WORK_ROWS + EXTRA_ITEMS }, (_, index) => ({
    key: `ABC-${index}`,
    title: '"'.repeat(LONG_TEXT_LENGTH),
    url: "https://x.test",
    state: "available" as const,
  }))
  const model = dashboardPaneModel([], { work: jiraWork(items) })
  const encoded = encodePaneModel(model)
  expect(encoded.length).toBeLessThanOrEqual(MAX_COMMAND_TEXT_CHARS)
  expect(model.work.rows.length).toBeLessThanOrEqual(MAX_PANE_WORK_ROWS)
  expect(model.work.overflow).toMatch(OVERFLOW)
  expect(parsePaneModel(encoded)).toEqual(paneHead(model))
})

test("a work section with too many rows, an overlong title or an unknown key is refused", () => {
  const overlong = "y".repeat(PANE_TEXT_CHARACTERS + 1)
  const tooMany = Array.from({ length: MAX_PANE_WORK_ROWS + 1 }, () => "row")
  for (const work of [
    { title: "t", rows: tooMany },
    { title: overlong, rows: [] },
    { title: "t", rows: [overlong] },
    { title: "t", rows: [], note: "x" },
    { rows: [] },
    "rows",
  ]) {
    expect(parsePaneModel(withField("work", work))).toBeUndefined()
  }
  expect(parsePaneModel(withField("work", { title: "t", rows: ["row"] }))?.work.rows).toEqual([
    "row",
  ])
})

test("the pane draws the tracker's work under a heading naming the tracker, and draws none for plans alone", () => {
  const work = jiraWork([
    { key: "ABC-1", title: "Add a widget", url: "https://x.test/ABC-1", state: "ready" },
  ])
  const drawn = drawnText(dashboardPaneTree(RECORDING_ELEMENTS, dashboardPaneModel([], { work })))
  expect(drawn).toContain('WORK · JIRA: JIRA ITEMS THE FILTER "PROJECT = ABC" ADMITS ')
  expect(drawn).toContain("· ABC-1 · ready · Add a widget")
  const plansOnly = drawnText(dashboardPaneTree(RECORDING_ELEMENTS, dashboardPaneModel([])))
  expect(plansOnly.some((line) => line.startsWith("WORK"))).toBe(false)
})
