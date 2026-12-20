/** The Queue tab: the tracker's items as the engine cuts them for the wire, and as the pane draws them. */
import { expect, test } from "bun:test"
import type { DashboardWork } from "@makina/core/dashboardWork.ts"
import { MAX_SERVICE_PAGES } from "@makina/core/httpClient.ts"
import { nowView } from "@makina/core/nowView.ts"
import { inputs, NOW, record } from "@makina/core/test/nowViewFixture.ts"
import { required } from "@makina/core/test/required.ts"
import { MAX_COMMAND_TEXT_CHARS } from "../src/bridgeProtocol.ts"
import { dashboardPaneTree } from "../src/dashboardPaneView.tsx"
import { paneNowParts } from "../src/paneNow.ts"
import { assemblePaneNow } from "../src/paneNowAssemble.ts"
import {
  encodePaneNowHead,
  MAX_PANE_QUEUE_ITEMS,
  MAX_PANE_QUEUE_LEFT,
  parsePaneNowHead,
} from "../src/paneNowModel.ts"
import { queueOf } from "../src/paneQueue.ts"
import { queueNodes } from "../src/paneQueueView.tsx"
import { LAYOUT_ELEMENTS, layoutLines, viewOf } from "./claudePaneNowLayout.ts"

/** The width the Queue tab is laid out at. */
const COLUMNS = 60
/** Items the tracker holds past the pane's list, and the length of an over-long title. */
const EXTRA_ITEMS = 3
const LEFT_OUT = 2
const LONG_TEXT_LENGTH = 400
const SIXTEEN = 16

/** The work a Jira tracker gives with the given items. */
function jiraWork(items: DashboardWork["items"], more = 0, error?: string): DashboardWork {
  return {
    service: "Jira",
    selection: 'Jira items the filter "project = ABC" admits',
    items,
    more,
    ...(error !== undefined && { error }),
  }
}

/** One item of the tracker in `state`. */
function item(key: string, state: DashboardWork["items"][number]["state"], title = `Item ${key}`) {
  return { key, title, url: `https://x.test/${key}`, state }
}

test("the tracker's work is the Queue: titled by the tracker, each item with where makina has it", () => {
  const work = jiraWork(
    [
      item("ABC-1", "ready"),
      { ...item("ABC-2", "blocked"), cause: "a sub-issue is not selected" },
      item("ABC-3", "available"),
    ],
    LEFT_OUT,
  )
  const { head, items } = queueOf(inputs({ work }))
  expect(head).toEqual({
    title: 'Jira: Jira items the filter "project = ABC" admits',
    more: LEFT_OUT,
  })
  expect(items.map((entry) => [entry.key, entry.state, entry.cause])).toEqual([
    ["ABC-1", "ready", undefined],
    ["ABC-2", "blocked", "a sub-issue is not selected"],
    ["ABC-3", "available", undefined],
  ])
})

test("plans alone have no Queue: no title, no items and no note", () => {
  expect(queueOf(inputs())).toEqual({ head: { title: "", more: 0 }, items: [] })
})

test("a tracker that cannot be read, or selects nothing, says so in the Queue's note", () => {
  const failed = queueOf(inputs({ work: jiraWork([], 0, "the service answered 503") })).head
  expect(failed.note).toBe("Cannot read Jira in full: the service answered 503")
  const empty = queueOf(inputs({ work: jiraWork([]) })).head
  expect(empty.note).toBe("No open Jira items match the settings.")
})

test("a capped listing carries the next unchecked page across the pane wire and qualifies the empty queue count", () => {
  const nextPage = MAX_SERVICE_PAGES + 1
  const work = { ...jiraWork([]), nextPage }
  const data = inputs({ work })
  const parts = paneNowParts(nowView(data, NOW), queueOf(data), () => undefined)
  const head = parsePaneNowHead(JSON.parse(encodePaneNowHead(parts.head)))
  expect(head?.queue.nextPage).toBe(nextPage)
  expect(
    parsePaneNowHead({ ...parts.head, queue: { ...parts.head.queue, nextPage: -1 } }),
  ).toBeUndefined()
  const pane = required(assemblePaneNow(parts.head, parts.fragments), "partial queue pane")
  const tree = dashboardPaneTree(
    LAYOUT_ELEMENTS,
    { now: pane, plans: { total: 0, digest: "0", rows: [] } },
    { frame: 0, columns: COLUMNS },
  )
  expect(layoutLines(tree, COLUMNS).join("\n")).toContain("Queue 0+")
  const lines = layoutLines(queueNodes(LAYOUT_ELEMENTS, pane.queue, COLUMNS), COLUMNS)
  expect(lines).toContain('JIRA: JIRA ITEMS THE FILTER "PROJECT = ABC" ADMITS (KNOWN) 0')
  expect(lines).toContain(`Page ${nextPage} and later are unchecked. Counts are incomplete.`)
  expect(lines.join("\n")).not.toContain("No open Jira items match")
})

test("items past the list's cap are counted as more, with the tracker's own count added", () => {
  const items = Array.from({ length: MAX_PANE_QUEUE_ITEMS + EXTRA_ITEMS }, (_, index) =>
    item(`ABC-${index}`, "available"),
  )
  const { head, items: listed } = queueOf(inputs({ work: jiraWork(items, LEFT_OUT) }))
  expect(listed).toHaveLength(MAX_PANE_QUEUE_ITEMS)
  expect(head.more).toBe(EXTRA_ITEMS + LEFT_OUT)
})

test("the sub-items an item's record left out are named with their reason, the rest counted", () => {
  const left = Array.from({ length: MAX_PANE_QUEUE_LEFT + 2 }, (_, index) => `ABC-${index + 10}`)
  const intake = [
    record("ABC-1", {
      left,
      leftReasons: [{ key: "ABC-10", title: "Chart", reason: "it needs a design" }],
    }),
  ]
  const { items } = queueOf(inputs({ intake, work: jiraWork([item("ABC-1", "blocked")]) }))
  const [first] = items
  expect(first?.left).toHaveLength(MAX_PANE_QUEUE_LEFT)
  expect(first?.left[0]).toContain("it needs a design")
  expect(first?.left.at(-1)).toBe(`+${left.length - (MAX_PANE_QUEUE_LEFT - 1)} more left out`)
})

test("the Queue and its counts reach the view's Queue tab, and an item list fits one reply however long its text", () => {
  const long = "q".repeat(LONG_TEXT_LENGTH)
  const items = Array.from({ length: SIXTEEN }, (_, index) =>
    item(`ABC-${index}`, "blocked", long),
  ).map((entry) => ({ ...entry, cause: long }))
  const work = jiraWork(items)
  const data = inputs({ work })
  const view = nowView(data, NOW)
  const parts = paneNowParts(view, queueOf(data), () => undefined)
  expect(encodePaneNowHead(parts.head).length).toBeLessThanOrEqual(MAX_COMMAND_TEXT_CHARS / 2)
  for (const fragment of parts.fragments) {
    expect(JSON.stringify(fragment).length).toBeLessThanOrEqual(MAX_COMMAND_TEXT_CHARS / 2)
  }
  const pane = assemblePaneNow(parts.head, parts.fragments)
  expect(pane?.queue.items).toHaveLength(MAX_PANE_QUEUE_ITEMS)
  expect(viewOf(data).counts.items).toBe(SIXTEEN)
})

test("the Queue tab draws its heading with the item count, each item's state at its right and its cause and left-out lines under it", () => {
  const intake = [
    record("ABC-2", {
      left: ["ABC-9"],
      leftReasons: [{ key: "ABC-9", reason: "it needs a design" }],
    }),
  ]
  const work = jiraWork(
    [item("ABC-1", "ready"), { ...item("ABC-2", "blocked"), cause: "the plan needs a person" }],
    LEFT_OUT,
  )
  const data = inputs({ intake, work })
  const parts = paneNowParts(nowView(data, NOW), queueOf(data), () => undefined)
  const pane = assemblePaneNow(parts.head, parts.fragments)
  const lines = layoutLines(queueNodes(LAYOUT_ELEMENTS, pane?.queue as never, COLUMNS), COLUMNS)
  expect(lines).toEqual([
    "",
    'JIRA: JIRA ITEMS THE FILTER "PROJECT = ABC" ADMITS 4',
    `ABC-1 Item ABC-1${" ".repeat(COLUMNS - "ABC-1 Item ABC-1".length - "ready".length)}ready`,
    `ABC-2 Item ABC-2${" ".repeat(COLUMNS - "ABC-2 Item ABC-2".length - "blocked".length)}blocked`,
    "  the plan needs a person",
    "  ⊘ ABC-9: it needs a design",
    `+${LEFT_OUT} more`,
  ])
})
