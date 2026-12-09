/** The rails of work no item owns, the reading rows built from real reader events, left-out titles and the quiet lists. */
import { expect, test } from "bun:test"
import process from "node:process"
import { nowView } from "../src/nowView.ts"
import { readingCard, reducedReadingCard } from "../src/readingCard.ts"
import type { WorkItem } from "../src/workSource.ts"
import {
  cardsOf,
  inputs,
  labelsOf,
  NOW,
  only,
  plan,
  record,
  section,
  task,
} from "./nowViewFixture.ts"
import { CARD_START, EVENT_GAP_MS, sampleRow } from "./workCardFixture.ts"

/** Four things offered, one more than the list holds. */
const OFFERED = 4
const LEFT_OVER = 1
const WRITER = { pid: process.pid, startedAt: CARD_START }

/** An item split into four open sub-items. */
function fourParts(): WorkItem {
  const part = (key: string, title: string) => ({ key, title, body: "", url: "u", open: true })
  return {
    key: "128",
    title: "Billing page",
    body: "",
    url: "https://tracker.example/128",
    parts: [
      part("129", "Invoice table"),
      part("130", "Tax settings"),
      part("131", "Export"),
      part("132", "Legacy"),
    ],
  }
}

test("a reading card built from real reader events names its rows by label and title", () => {
  const events = [
    { kind: "item-started", model: "m" },
    { kind: "item-read", tasks: 4 },
    { kind: "task-started", key: "129" },
    { kind: "task-read", key: "129", files: 3 },
    { kind: "task-started", key: "130" },
    { kind: "reader-replaced", key: "130" },
    { kind: "task-again", key: "131" },
    { kind: "task-started", key: "132" },
    { kind: "task-left", key: "132", reason: "needs a decision" },
  ] as const
  let card = readingCard(fourParts(), CARD_START, WRITER)
  let at = CARD_START
  for (const event of events) {
    at += EVENT_GAP_MS
    card = reducedReadingCard(card, event, at)
  }
  const view = nowView(
    inputs({
      workCards: [{ ...card, stale: false }],
      intake: [record("128", { state: "planning" })],
    }),
    at,
  )
  const [reader] = cardsOf(only(view), "working")
  expect(reader?.agents.map((row) => [row.name, row.state, row.note, row.tag])).toEqual([
    ["item", "done", "split into 4 tasks", undefined],
    ["#129 Invoice table", "done", "3 files", undefined],
    ["#130 Tax settings", "running", "fresh reader", "fresh"],
    ["#131 Export", "queued", "read again", "again"],
  ])
  expect(labelsOf(only(view), "left-out")).toEqual(["#132 Legacy"])
})

test("a plan no item owns: proposal rail plan and approve, and the sentence names the plans", () => {
  const one = nowView(
    inputs({
      plans: [
        plan("0001-a", {
          staged: true,
          planningBranch: "plans/a",
          tasks: [task("t1"), task("t2")],
        }),
      ],
    }),
    NOW,
  )
  const block = only(one)
  expect(block.rail.steps).toEqual(["plan", "approve"])
  expect(block.rail.steps[block.rail.current]).toBe("approve")
  expect(block.rail.tone).toBe("wait")
  expect(block.sentence).toBe("the plan has 2 tasks")
  expect(block.subject.label).toBeUndefined()
  const many = nowView(
    inputs({
      plans: [
        plan("0001-a", { staged: true, planningBranch: "plans/a", tasks: [task("t1")] }),
        plan("0002-b", { staged: true, planningBranch: "plans/a", tasks: [task("t1")] }),
        plan("0003-c", { staged: true, planningBranch: "plans/a", tasks: [task("t1")] }),
      ],
    }),
    NOW,
  )
  expect(only(many).sentence).toBe("3 plans are written")
})

test("a planning in flight sits at plan, tone work", () => {
  const card = {
    ...sampleRow("x"),
    id: "planning:p",
    kind: "planning" as const,
    title: "Usage chart",
    stage: "authoring",
    startedAt: CARD_START,
    updatedAt: CARD_START,
    rows: [],
    writer: WRITER,
    stale: false,
  }
  const block = only(nowView(inputs({ workCards: [card as never] }), CARD_START + EVENT_GAP_MS))
  expect(block.rail.steps).toEqual(["plan", "approve"])
  expect(block.rail.steps[block.rail.current]).toBe("plan")
  expect(block.rail.tone).toBe("work")
})

test("a left-out sub-item reads with its title from the record, with the reason as detail", () => {
  const view = nowView(
    inputs({
      plans: [plan("0001-a", { execution: "running", tasks: [task("t1")] })],
      intake: [
        record("128", {
          plans: ["0001-a"],
          left: ["133"],
          leftReasons: [{ key: "133", reason: "needs a person", title: "Legacy importer" }],
        }),
      ],
    }),
    NOW,
  )
  const left = section(only(view), "left-out")
  expect(left?.kind === "rows" && left.rows.map((row) => [row.label, row.detail])).toEqual([
    ["#133 Legacy importer", "needs a person"],
  ])
})

test("the quiet next list: tracker items nobody took first, then plans, three in all", () => {
  const items = ["201", "202"].map((key) => ({
    key,
    title: `Item ${key}`,
    url: "u",
    state: "available" as const,
  }))
  const base = {
    plans: [plan("0001-a", { tasks: [task("t1")] }), plan("0002-b", { tasks: [task("t1")] })],
    work: { service: "GitHub", selection: "x", items, more: 0 },
  }
  const off = nowView(inputs(base), NOW)
  const next = section(off, "next")
  expect(next?.kind === "rows" && next.rows.map((row) => [row.label, row.note])).toEqual([
    ["#201 Item 201", "start the watch to take it"],
    ["#202 Item 202", "start the watch to take it"],
    ["Plan 0001-a", undefined],
  ])
  expect(next?.kind === "rows" && [next.count, next.more]).toEqual([OFFERED, LEFT_OVER])
  expect(next?.kind === "rows" && next.rows[2]?.actions.map((a) => a.kind)).toEqual(["start"])
  const watching = nowView(inputs({ ...base, watch: { kind: "on" } }), NOW)
  const taken = section(watching, "next")
  expect(taken?.kind === "rows" && taken.rows[0]?.note).toBe("taken at the next look")
})

test("a planning batch no planning card covers is a quiet planning row", () => {
  const plans = [
    plan("0001-a", {
      title: "Billing",
      staged: true,
      planningBranch: "plans/b",
      planningAuthoring: true,
    }),
  ]
  const view = nowView(inputs({ plans }), NOW)
  const rows = section(view, "planning")
  expect(rows?.kind === "rows" && rows.rows.map((row) => [row.label, row.note])).toEqual([
    ["Billing", "written, not reviewed: it cannot be approved yet"],
  ])
  expect(rows?.kind === "rows" && rows.title).toBe("BEING PLANNED")
})
