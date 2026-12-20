/** The blocks of work before a run in the Now view: readings, approvals and blocked items, and what cannot be read. */
import { expect, test } from "bun:test"
import { nowView } from "../src/nowView.ts"
import { MAX_NEEDS_BLOCKS } from "../src/nowViewBounds.ts"
import {
  cardsOf,
  inputs,
  labelsOf,
  NOW,
  only,
  plan,
  reading,
  record,
  section,
  task,
} from "./nowViewFixture.ts"
import { CARD_START, sampleRow } from "./workCardFixture.ts"

const ITEM_READ_IN = 5000
const READERS_START = 6000
const READY_AGE = 600_000

/** A reading of item 128 with a reader replaced, a task read again and a task left out. */
function readingFixture() {
  return reading(
    {
      item: "128",
      title: "Usage chart",
      left: [{ key: "131", title: "Export it", reason: "needs a decision from a person" }],
    },
    [
      sampleRow("reader:item", {
        name: "Item reader",
        state: "done",
        startedAt: CARD_START,
        endedAt: CARD_START + ITEM_READ_IN,
      }),
      sampleRow("task:129", {
        name: "129 Chart",
        state: "running",
        startedAt: CARD_START + READERS_START,
        fresh: true,
      }),
      sampleRow("task:130", {
        name: "130 Legend",
        state: "running",
        startedAt: CARD_START + READERS_START,
        again: true,
      }),
      sampleRow("task:131", { name: "131 Export", state: "left" }),
      sampleRow("task:132", { name: "132 Axis", state: "queued" }),
    ],
  )
}

test("reading: the readers at work, one replaced, one read again, one task left out", () => {
  const card = readingFixture()
  const view = nowView(
    inputs({
      workCards: [card],
      intake: [record("128", { title: "Usage chart", state: "planning", left: ["131"] })],
    }),
    NOW,
  )
  const block = only(view)
  expect(view.state).toBe("working")
  expect(block.headline).toBe("Reading")
  expect(block.rail.steps).toEqual(["read", "approve", "implement", "gates", "closed"])
  expect(block.rail.steps[block.rail.current]).toBe("read")
  expect(block.subject).toMatchObject({ label: "#128", aside: "github issue" })
  expect(block.subject.item?.label).toBe("#128")
  expect(block.subject.item?.sourceLabel).toBe("github issue")
  expect(block.sentence).toBe("0 of 4 sub-items read · 2 reading · 1 left out")
  const [reader] = cardsOf(block, "working")
  expect(reader?.item).toBe("128")
  expect(reader?.agents.map((row) => [row.name, row.state, row.tag, row.note])).toEqual([
    ["item", "done", undefined, undefined],
    ["#129 Chart", "running", "fresh", "fresh reader"],
    ["#130 Legend", "running", "again", "read again"],
    ["#132 Axis", "queued", undefined, "waiting for a free slot"],
  ])
  expect(reader?.log).toEqual([
    "› #129: reply refused, reader replaced",
    "› #130: waited on a task left out, read again",
  ])
  expect(labelsOf(block, "left-out")).toEqual(["#131 Export it"])
  const left = section(block, "left-out")
  expect(left?.kind === "rows" && left.rows[0]?.detail).toBe("needs a decision from a person")
})

test("a reading whose writer is gone is not shown", () => {
  const view = nowView(inputs({ workCards: [{ ...reading({ item: "128" }), stale: true }] }), NOW)
  expect(view.blocks).toEqual([])
})

test("awaiting approval: the plan's tasks, each with what it follows, and the approving action", () => {
  const view = nowView(
    inputs({
      plans: [
        plan("0001-a", {
          staged: true,
          status: "proposed",
          planningBranch: "plans/usage",
          tasks: [task("t1"), task("t2", { dependsOn: ["t1"] })],
        }),
      ],
      intake: [
        record("128", {
          state: "ready",
          branch: "plans/usage",
          plans: ["0001-a"],
          parts: ["129", "130"],
          savedAt: NOW - READY_AGE,
        }),
      ],
    }),
    NOW,
  )
  const block = only(view)
  expect(view.state).toBe("needs you")
  expect(block.state).toBe("needs you")
  expect(block.headline).toBe("Waiting for you")
  expect(block.rail.steps).toEqual(["read", "approve", "implement", "gates", "closed"])
  expect(block.rail.steps[block.rail.current]).toBe("approve")
  expect(block.rail.tone).toBe("wait")
  expect(block.sentence).toBe("the item is read into 2 tasks")
  expect(block.clock).toBe("10m")
  expect(block.subject).toMatchObject({ label: "#128", aside: "github issue" })
  const [card] = cardsOf(block, "needs-you")
  expect(card?.title).toBe("Approve the plan")
  expect(card?.who).toBe("2 tasks")
  expect(card?.item).toBe("128")
  expect(card?.actions[0]).toEqual({
    kind: "approve",
    label: "approve",
    primary: true,
    target: "plans/usage",
    plan: "0001-a",
    start: true,
  })
  const rows = section(block, "plan")
  expect(rows?.kind === "rows" && rows.rows.map((row) => [row.tag, row.label, row.note])).toEqual([
    ["01", "Task t1", undefined],
    ["02", "Task t2", "after 01"],
  ])
  expect(view.band?.text).toBe("needs you: approve the plan")
  expect(view.band?.step).toBe("approve")
})

test("a legacy draft is approved by its prefixed slug", () => {
  const view = nowView(
    inputs({ plans: [plan("0007-old", { staged: true, tasks: [task("t1")] })] }),
    NOW,
  )
  const [card] = cardsOf(only(view), "needs-you")
  expect(card?.actions[0]?.target).toBe("legacy/0007-old")
})

test("a proposal still being written is no block", () => {
  const view = nowView(
    inputs({
      plans: [plan("0001-a", { staged: true, planningBranch: "plans/x", planningAuthoring: true })],
    }),
    NOW,
  )
  expect(view.blocks).toEqual([])
})

test("three blocks that need you: two stay blocks, the third is a row of the list that follows", () => {
  const view = nowView(
    inputs({
      plans: [
        plan("0001-a", { staged: true, planningBranch: "plans/a", tasks: [task("t1")] }),
        plan("0002-b", { staged: true, planningBranch: "plans/b", tasks: [task("t1")] }),
      ],
      intake: [
        record("200", { state: "blocked", cause: "the item names a file that does not exist" }),
      ],
    }),
    NOW,
  )
  expect(MAX_NEEDS_BLOCKS).toBe(2)
  expect(view.blocks).toHaveLength(2)
  expect(view.state).toBe("needs you")
  const also = section(view, "also-waiting")
  expect(also?.kind === "rows" && also.count).toBe(1)
  expect(also?.kind === "rows" && also.rows[0]?.actions.map((action) => action.kind)).toEqual([
    "item",
  ])
  expect(view.blocks.every((block) => block.state === "needs you")).toBe(true)
})

test("a blocked item names its cause", () => {
  const view = nowView(
    inputs({
      intake: [
        record("200", { state: "blocked", cause: "the item names a file that does not exist" }),
      ],
    }),
    NOW,
  )
  const block = only(view)
  expect(block.headline).toBe("Blocked")
  expect(block.sentence).toBe("Read it again as it is, or change it on the tracker first.")
  expect(block.rail.steps[block.rail.current]).toBe("read")
  expect(block.rail.tone).toBe("failed")
  expect(cardsOf(block, "needs-you")[0]?.cause).toBe("the item names a file that does not exist")
})

test("an unreadable record is a line of failures, not a block, and the rest of the view stands", () => {
  const view = nowView(
    inputs({
      plans: [
        plan("0009-bad", { invalidRecord: true, checkpointError: "frontmatter is not closed" }),
        plan("0001-a"),
      ],
      runs: [{ slug: "0001-a", error: "the stage record cannot be read" }],
      failures: ["the settings cannot be read: bad toml"],
    }),
    NOW,
  )
  expect(view.blocks).toEqual([])
  expect(view.failures).toEqual([
    "the settings cannot be read: bad toml",
    "0009-bad: its record cannot be read: frontmatter is not closed",
    "0001-a: its run cannot be shown: the stage record cannot be read",
  ])
  expect(view.counts.plans).toBe(1)
})

test("blocked intake records and unowned planning approvals sort by savedAt and planningSavedAt", () => {
  const OldAt = 1000
  const MidAt = 2000
  const NewAt = 3000
  const view = nowView(
    inputs({
      plans: [
        plan("0001-a", {
          staged: true,
          planningBranch: "plans/a",
          planningSavedAt: MidAt,
          tasks: [task("t1")],
        }),
        plan("0002-b", {
          staged: true,
          planningBranch: "plans/b",
          planningSavedAt: OldAt,
          tasks: [task("t1")],
        }),
      ],
      intake: [
        record("200", {
          state: "blocked",
          cause: "missing touch",
          savedAt: NewAt,
        }),
      ],
    }),
    NOW,
  )
  expect(view.blocks.map((block) => block.id)).toEqual(["blocked:200", "approve:plans/a"])
  const also = section(view, "also-waiting")
  expect(also?.kind === "rows" && also.rows.map((row) => row.actions[0]?.target)).toEqual([
    "plans/b",
  ])
})

test("a blocked item whose plan is staged says that the plan is approved in its own block", () => {
  const view = nowView(
    inputs({
      plans: [plan("0001-a", { staged: true, planningBranch: "plans/usage", tasks: [task("t1")] })],
      intake: [record("128", { state: "blocked", branch: "plans/usage", plans: ["0001-a"] })],
    }),
    NOW,
  )
  const blocked = view.blocks.find((block) => block.headline === "Blocked")
  expect(blocked?.sentence.startsWith("Its staged plan awaits approval in its own block. ")).toBe(
    true,
  )
  const alone = nowView(inputs({ intake: [record("128", { state: "blocked" })] }), NOW)
  expect(alone.blocks[0]?.sentence.startsWith("Its staged plan")).toBe(false)
})
