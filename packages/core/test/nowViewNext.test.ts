/** What the Now view says happens next to an item, a batch of plans and a proposal, and the action it offers. */
import { expect, test } from "bun:test"
import { nowView } from "../src/nowView.ts"
import type { NowRow, NowView } from "../src/nowViewTypes.ts"
import type { WatchView } from "../src/watchView.ts"
import {
  cardsOf,
  DESTINATION,
  inputs,
  inReview,
  NOW,
  only,
  plan,
  reading,
  record,
  section,
  task,
} from "./nowViewFixture.ts"

const WATCH_ON: WatchView = { kind: "on" }
const BLOCKED_ITEM = record("200", { state: "blocked", cause: "no such file" })
const BUSY_SENTENCE = "It can be read again once the watch or auto mode has stopped."
const BETWEEN_STEPS = 3
const AUTOMATIC = { delivers: false, selection: "x", approves: "automatic" } as const

/** The rows of a quiet list, none when absent. */
function rowsOf(view: NowView, id: "for-watch" | "next" | "waiting" | "planning"): NowRow[] {
  const found = section(view, id)
  if (found?.kind === "rows") {
    return [...found.rows]
  }
  return []
}

/** A staged plan on the branch `plans/usage`. */
function staged(slug = "0001-a") {
  return plan(slug, { staged: true, planningBranch: "plans/usage", tasks: [task("t1")] })
}

const OWNER = record("128", { state: "ready", branch: "plans/usage", plans: ["0001-a"] })

test("a blocked item offers to be read again while no mode runs, and says so", () => {
  const block = only(nowView(inputs({ intake: [BLOCKED_ITEM] }), NOW))
  expect(block.sentence).toBe("Read it again as it is, or change it on the tracker first.")
  const [card] = cardsOf(block, "needs-you")
  expect(card?.cause).toBe("no such file")
  expect(card?.actions).toEqual([
    { kind: "item", label: "read it again", primary: true, item: "200", destination: DESTINATION },
  ])
})

test("a blocked item under a watch or auto mode offers nothing and says who reads it again", () => {
  const watched = only(nowView(inputs({ intake: [BLOCKED_ITEM], watch: WATCH_ON }), NOW))
  expect(watched.sentence).toBe("The watch reads it again once it changes on the tracker.")
  expect(cardsOf(watched, "needs-you")[0]?.actions).toEqual([])
  const other = only(
    nowView(inputs({ intake: [BLOCKED_ITEM], watch: { kind: "on", item: "7" } }), NOW),
  )
  expect(other.sentence).toBe(BUSY_SENTENCE)
  const auto = only(nowView(inputs({ intake: [BLOCKED_ITEM], auto: true }), NOW))
  expect(auto.sentence).toBe(BUSY_SENTENCE)
  expect(cardsOf(auto, "needs-you")[0]?.actions).toEqual([])
})

const BETWEEN = [
  record("1", { state: "planning" }),
  record("2", { state: "ready", branch: "plans/none" }),
  record("3", { state: "approved", plans: ["0001-a"] }),
]
const COMPLETE = [plan("0001-a", { execution: "complete" })]

test("items between steps wait for the watch, with what happens to each", () => {
  const view = nowView(inputs({ intake: BETWEEN, plans: COMPLETE }), NOW)
  const rows = rowsOf(view, "for-watch")
  expect(section(view, "for-watch")?.title).toBe("WAITING FOR THE WATCH")
  const nothing = "nothing takes it while the watch is off"
  expect(rows.map((row) => [row.label, row.mark, row.note, row.detail, row.item])).toEqual([
    ["#1 Issue 1", "waiting", "its reading was interrupted", nothing, "1"],
    ["#2 Issue 2", "waiting", "its approval is not recorded yet", nothing, "2"],
    ["#3 Issue 3", "waiting", "implemented, not closed yet", nothing, "3"],
  ])
  expect(rows[0]?.actions).toEqual([
    { kind: "item", label: "continue", primary: false, item: "1", destination: DESTINATION },
  ])
})

test("completed implementation without a tracker transition only waits for its completion update", () => {
  const view = nowView(
    inputs({
      intake: [record("ABC-7", { source: "jira", plans: ["0001-a"] })],
      plans: COMPLETE,
      settings: { delivers: false, selection: "Jira items", skipsTrackerCompletion: true },
    }),
    NOW,
  )
  expect(rowsOf(view, "for-watch")[0]?.note).toBe("completion update pending")
})

test("a tracker item without a completion transition shows landing after review", () => {
  const item = nowView(
    inputs({
      plans: [inReview("0001-a")],
      intake: [record("ABC-7", { source: "jira", plans: ["0001-a"] })],
      watch: WATCH_ON,
      settings: { delivers: true, selection: "Jira items", skipsTrackerCompletion: true },
    }),
    NOW,
  )
  const block = only(item)
  expect(block.rail.steps).toEqual(["read", "approve", "implement", "gates", "in review", "landed"])
  const review = section(block, "waiting")
  expect(review?.kind === "rows" && review.rows[0]?.detail).toBe(
    "once it is merged into main, the watch lands the plan",
  )
})

test("the watch shows a refused close and the earliest retry instead of promising the next look", () => {
  const closeRetry = { at: NOW, failures: 1, cause: "transition denied" }
  const intake = [record("3", { state: "approved", plans: ["0001-a"], closeRetry })]
  const view = nowView(inputs({ intake, plans: COMPLETE, watch: WATCH_ON }), NOW)
  const [row] = rowsOf(view, "for-watch")
  expect(row?.note).toBe("closing failed: transition denied")
  expect(row?.detail).toContain(new Date(NOW).toISOString())
})

test("the watch queues an item between steps, and auto mode leaves it to a stop", () => {
  const watched = rowsOf(
    nowView(inputs({ intake: BETWEEN, plans: COMPLETE, watch: WATCH_ON }), NOW),
    "for-watch",
  )
  expect(watched.map((row) => row.detail)).toEqual(
    Array.from({ length: BETWEEN_STEPS }, () => "in the watch queue"),
  )
  expect(watched.flatMap((row) => row.actions)).toEqual([])
  const auto = rowsOf(
    nowView(inputs({ intake: BETWEEN, plans: COMPLETE, auto: true }), NOW),
    "for-watch",
  )
  expect(auto[0]?.detail).toBe("it waits for the watch or auto mode to stop")
  expect(auto[0]?.actions).toEqual([])
})

test("an incomplete intake queue leaves known work visible but withholds unscoped watch predictions", () => {
  const context = { intakeIncomplete: true, watch: WATCH_ON } as const
  const pending = nowView(inputs({ ...context, intake: BETWEEN, plans: COMPLETE }), NOW)
  expect(rowsOf(pending, "for-watch").map((row) => row.detail)).toEqual(
    Array.from({ length: BETWEEN_STEPS }, () => "the watch's intake queue cannot be read in full"),
  )
  expect(rowsOf(pending, "for-watch").flatMap((row) => row.actions)).toEqual([])
  const blocked = only(nowView(inputs({ ...context, intake: [BLOCKED_ITEM] }), NOW))
  expect(blocked.sentence).toContain("intake queue cannot be read in full")
  expect(cardsOf(blocked, "needs-you")[0]?.actions).toEqual([])
  const approval = only(
    nowView(inputs({ ...context, plans: [staged()], intake: [OWNER], settings: AUTOMATIC }), NOW),
  )
  expect(approval.headline).toBe("Awaiting readable intake records")
  const review = only(
    nowView(
      inputs({
        ...context,
        plans: [inReview("0001-a")],
        intake: [record("3", { plans: ["0001-a"] })],
      }),
      NOW,
    ),
  )
  const waiting = section(review, "waiting")
  expect(waiting?.kind === "rows" && waiting.rows[0]?.detail).toBe(
    "once it is merged into main, the watch lands the plan",
  )
  const named = nowView(
    inputs({ ...context, watch: { kind: "on", item: "1" }, intake: BETWEEN, plans: COMPLETE }),
    NOW,
  )
  expect(rowsOf(named, "for-watch")[0]?.detail).toBe("in the watch queue")
})

test("an item with a live reading card, or a ready one a staged batch holds, is not waiting", () => {
  const items = [
    record("1", { state: "planning" }),
    record("2", { state: "ready", branch: "plans/usage" }),
  ]
  const view = nowView(
    inputs({ intake: items, plans: [staged()], workCards: [reading({ item: "1" })] }),
    NOW,
  )
  expect(rowsOf(view, "for-watch")).toEqual([])
})

test("an item nobody took says what takes it", () => {
  const items = [{ key: "201", title: "Item 201", url: "u", state: "available" as const }]
  const unverified = { service: "GitHub", selection: "x", items, more: 0 }
  expect(rowsOf(nowView(inputs({ work: unverified }), NOW), "next")[0]?.actions).toEqual([])
  const work = { ...unverified, destination: DESTINATION }
  const row = (watch: WatchView, auto = false) =>
    rowsOf(nowView(inputs({ work, watch, auto }), NOW), "next")[0]
  expect(row(WATCH_ON)?.note).toBe("in the watch queue")
  expect(row({ kind: "on", item: "9" })?.note).toBe("the watch is on another item")
  expect(row({ kind: "resumes", since: NOW })?.note).toBe("eligible when the watch resumes")
  const off = row({ kind: "off" })
  expect(off?.note).toBe("start the watch to take it")
  expect(off?.actions).toEqual([
    { kind: "item", label: "take it", primary: false, item: "201", destination: DESTINATION },
  ])
  expect(row({ kind: "off" }, true)?.actions).toEqual([])
})

test("the settings approve by themselves while the watch covers the item", () => {
  const view = nowView(
    inputs({ plans: [staged()], intake: [OWNER], settings: AUTOMATIC, watch: WATCH_ON }),
    NOW,
  )
  const block = only(view)
  expect([view.state, block.state]).toEqual(["watching", "working"])
  expect(view.opens).toEqual([])
  expect(view.hint).toBe("Nothing is running: the watch approves the plan once it has checked it.")
  expect(block.headline).toBe("Awaiting automatic approval")
  expect(block.sentence).toBe("The watch will check the plan before approving it.")
  expect(block.rail.tone).toBe("wait")
  const [card] = cardsOf(block, "working")
  expect(card?.title).toBe("Automatic approval enabled")
  expect(card?.cause).toBe(
    "No manual approval needed. The watch checks the plan when it reaches this item.",
  )
  expect(card?.actions.map((action) => action.kind)).toEqual(["plans"])
})

test("the settings approve only while the watch runs, else a person does", () => {
  const block = only(
    nowView(inputs({ plans: [staged()], intake: [OWNER], settings: AUTOMATIC }), NOW),
  )
  expect(block.state).toBe("needs you")
  expect(cardsOf(block, "needs-you")[0]?.cause).toBe(
    "The settings approve it by themselves, but only while the watch runs. Approve it here, or start the watch.",
  )
})

test("an approval under way is working and wins over the settings", () => {
  const view = nowView(
    inputs({
      plans: [staged()],
      intake: [OWNER],
      settings: AUTOMATIC,
      watch: WATCH_ON,
      approving: ["plans/usage"],
    }),
    NOW,
  )
  const block = only(view)
  expect([block.state, block.headline, block.rail.tone]).toEqual(["working", "Approving", "work"])
  expect(block.sentence).toBe("Checking the batch and landing it on the base branch.")
  expect(block.actions).toEqual([
    { kind: "stop", label: "stop", primary: false, target: "plans/usage" },
  ])
  const [card] = cardsOf(block, "working")
  expect(card?.title).toBe("Approval under way")
  expect(card?.cause).toBe(
    "Its report arrives in the conversation when it settles. /makina-stop stops it.",
  )
  expect(card?.actions.map((action) => action.kind)).toEqual(["plans"])
})

test("the approve action starts only a batch of one plan, and the plans action names its first plan", () => {
  const [single] = cardsOf(only(nowView(inputs({ plans: [staged()] }), NOW)), "needs-you")
  expect(single?.actions.find((action) => action.kind === "approve")?.start).toBe(true)
  expect(single?.actions.find((action) => action.kind === "plans")?.plan).toBe("0001-a")
  const both = only(nowView(inputs({ plans: [staged(), staged("0002-b")] }), NOW))
  const approve = cardsOf(both, "needs-you")[0]?.actions.find((action) => action.kind === "approve")
  expect(approve?.start).toBeUndefined()
})

test("an unreviewed batch gets one row with the action that reviews it", () => {
  const written = (slug: string, title: string) =>
    plan(slug, { title, staged: true, planningBranch: "plans/b", planningAuthoring: true })
  const view = nowView(
    inputs({ plans: [written("0001-a", "Billing"), written("0002-b", "Search")] }),
    NOW,
  )
  const rows = rowsOf(view, "planning")
  expect(rows.map((row) => [row.label, row.note, row.mark])).toEqual([
    ["Billing and 1 more", "not reviewed: it cannot be approved yet", "waiting"],
  ])
  expect(rows[0]?.actions).toEqual([
    { kind: "repair", label: "review it", primary: false, target: "planning:b/0001-a" },
  ])
})

test("an unreadable checkpoint explains the wait without offering resume or task retries", () => {
  const unreadable = plan("0001-a", {
    execution: "unreadable",
    checkpointError: "the checkpoint is invalid",
    tasks: [task("t1", { status: "failed" }), task("t2", { status: "failed" })],
  })
  const block = only(nowView(inputs({ plans: [unreadable] }), NOW))
  expect(block.headline).toBe("Unreadable")
  expect(block.sentence).toBe("0001-a cannot start: the checkpoint is invalid")
  expect(cardsOf(block, "needs-you")[0]?.actions.map(({ kind }) => kind)).toEqual(["log"])
  const failed = section(block, "failed")
  expect(failed?.kind === "rows" && failed.rows[0]?.actions).toEqual([])
})
