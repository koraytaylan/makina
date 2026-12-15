/** The blocks of a run that ends in a person's hands or a review: failed, stopped and delivered. */
import { expect, test } from "bun:test"
import { nowView } from "../src/nowView.ts"
import {
  agent,
  cardsOf,
  inputs,
  NOW,
  only,
  plan,
  record,
  run,
  saved,
  section,
  stage,
  task,
} from "./nowViewFixture.ts"

/** What a landed task cost, and how long ago a reviewer and a gate began. */

const LANDED_IN = 120_000
const OID_LENGTH = 40

/** A plan of four tasks: one landed, one in review, one waiting on it, one failed. */
function fourTasks() {
  return [
    task("t1", { status: "done", elapsedMs: LANDED_IN }),
    task("t2", { status: "in_review" }),
    task("t3", { dependsOn: ["t2"] }),
    task("t4", { status: "failed" }),
  ]
}

test("a failed run keeps its step, tones failed and offers resume, retry, log and no stop", () => {
  const view = nowView(
    inputs({
      plans: [
        plan("0001-a", {
          execution: "failed",
          checkpoint: saved("0001-a", {
            phase: "failed",
            failureReason: "task t4 failed its review",
          }),
          tasks: fourTasks(),
        }),
      ],
      runs: [
        run("0001-a", {
          t4: stage("failed", { log: [{ kind: "output", text: "bun test: 2 failed", at: NOW }] }),
        }),
      ],
    }),
    NOW,
  )
  const block = only(view)
  expect(view.state).toBe("needs you")
  expect(block.state).toBe("needs you")
  expect(block.headline).toBe("Failed")
  expect(block.rail.tone).toBe("failed")
  expect(block.rail.steps[block.rail.current]).toBe("implement")
  expect(block.sentence).toBe("Resume it, or retry the failed task.")
  const [card] = cardsOf(block, "needs-you")
  expect(card?.tone).toBe("failed")
  expect(card?.cause).toBe("task t4 failed its review")
  expect(card?.log).toEqual(["$ bun test: 2 failed"])
  expect(card?.actions.map((action) => [action.kind, action.plan, action.task])).toEqual([
    ["resume", "0001-a", undefined],
    ["retry", "0001-a", "t4"],
    ["log", "0001-a", "t4"],
  ])
  expect(view.band?.text).toBe("needs you: run failed")
})

test("retry from either a failed card or its sibling row counts every runnable failure", () => {
  const tasks = [
    task("first", { status: "failed" }),
    task("second", { status: "failed" }),
    task("excluded", { status: "failed", gated: true }),
  ]
  const block = only(
    nowView(inputs({ plans: [plan("0001-a", { execution: "failed", tasks })] }), NOW),
  )
  const [card] = cardsOf(block, "needs-you")
  const other = section(block, "failed")
  expect(card?.actions.find((action) => action.kind === "retry")?.failedCount).toBe(2)
  expect(other?.kind === "rows" && other.rows[0]?.actions[0]?.failedCount).toBe(2)
})

test("a run the host stopped needs you; a run a person stopped is parked", () => {
  const view = nowView(
    inputs({
      plans: [
        plan("0001-a", {
          title: "By the host",
          execution: "stopped",
          checkpoint: saved("0001-a", {
            phase: "stopped",
            stopReason: "stop requested from the automatic repair's own limit",
          }),
          tasks: [task("t1", { status: "done" }), task("t2")],
        }),
        plan("0002-b", {
          title: "By you",
          execution: "stopped",
          checkpoint: saved("0002-b", {
            phase: "stopped",
            stopReason: "stop requested from the dashboard",
          }),
          tasks: [task("t1", { status: "done" }), task("t2")],
        }),
      ],
    }),
    NOW,
  )
  const block = only(view)
  expect(block.subject.plan?.slug).toBe("0001-a")
  expect(block.headline).toBe("Stopped")
  expect(block.rail.tone).toBe("failed")
  const parked = section(view, "parked")
  expect(
    parked?.kind === "rows" && parked.rows.map((row) => [row.label, row.mark, row.note, row.plan]),
  ).toEqual([["By you", "stopped", "1/2 done", "0002-b"]])
  expect(parked?.kind === "rows" && parked.rows[0]?.actions.map((action) => action.kind)).toEqual([
    "resume",
  ])
  expect(view.state).toBe("needs you")
})

/** The request a delivered plan was opened as. */
const DELIVERY = {
  forge: "github",
  number: 41,
  url: "https://forge.example/41",
  branch: "plan/0001-a",
  head: "a".repeat(OID_LENGTH),
  rounds: 0,
} as const

test("in review without a round waits quietly in the list of what waits on others", () => {
  const delivery = DELIVERY
  const waiting = nowView(
    inputs({
      plans: [
        plan("0001-a", {
          execution: "in review",
          checkpoint: saved("0001-a", { phase: "review", delivery }),
          tasks: [task("t1", { status: "done" })],
        }),
      ],
      settings: { delivers: true, selection: "x" },
    }),
    NOW,
  )
  expect(waiting.blocks).toEqual([])
  expect(waiting.idle?.headline).toBe("Nothing is running.")
  const rows = section(waiting, "waiting")
  expect(
    rows?.kind === "rows" && rows.rows.map((row) => [row.label, row.note, row.detail, row.mark]),
  ).toEqual([
    [
      "0001-a",
      "request #41 · 10m",
      "once it is merged into main, check it here: nothing looks while the watch is off",
      "waiting",
    ],
  ])
})

test("in review with an item: the block holds the request's waiting row and the item's rail", () => {
  const view = nowView(
    inputs({
      plans: [
        plan("0001-a", {
          execution: "in review",
          checkpoint: saved("0001-a", { phase: "review", delivery: DELIVERY }),
          tasks: [task("t1", { status: "done" })],
        }),
      ],
      intake: [record("128", { plans: ["0001-a"] })],
      settings: { delivers: true, selection: "x" },
    }),
    NOW,
  )
  const block = only(view)
  expect(block.rail.steps).toEqual(["read", "approve", "implement", "gates", "in review", "closed"])
  expect(block.sentence).toBe("request #41 · awaiting its review")
  expect(block.clock).toBe("10m")
  expect(block.subject.label).toBe("#128")
  expect(block.subject.aside).toBe("0001-a")
  const waiting = section(block, "waiting")
  expect(
    waiting?.kind === "rows" && waiting.rows.map((row) => [row.label, row.note, row.detail]),
  ).toEqual([
    [
      "Request #41",
      "awaiting its review · 10m",
      "once it is merged into main, check it here: nothing looks while the watch is off",
    ],
  ])
})
test("in review with a feedback round is a working block with the round's card", () => {
  const delivery = DELIVERY
  const round = nowView(
    inputs({
      plans: [
        plan("0001-a", {
          execution: "running",
          checkpoint: saved("0001-a", {
            phase: "integrating",
            delivery: { ...delivery, rounds: 1, round: { kept: "b".repeat(OID_LENGTH) } },
          }),
          tasks: [task("t1", { status: "done" })],
        }),
      ],
      runs: [
        run("0001-a", {
          integration: stage("fix", { agents: [agent("a1", { role: "architect" })] }),
        }),
      ],
      settings: { delivers: true, selection: "x" },
    }),
    NOW,
  )
  const block = only(round)
  expect(round.state).toBe("working")
  expect(block.state).toBe("working")
  expect(block.headline).toBe("Answering review")
  expect(block.rail.tone).toBe("work")
  expect(block.rail.steps).toEqual(["implement", "gates", "in review", "landed"])
  expect(block.rail.steps[block.rail.current]).toBe("in review")
  expect(block.sentence).toBe("request #41 · answering the review")
  const [card] = cardsOf(block, "working")
  expect(card?.title).toBe("Feedback round 2")
  expect(card?.subtitle).toBe("request #41")
  expect(card?.stage).toBe("answer")
  expect(card?.track?.map((step) => step.name)).toEqual(["answer", "review", "gates", "push"])
  expect(card?.agents.map((row) => [row.name, row.state, row.note])).toEqual([
    ["architect", "running", undefined],
    ["reviewer", "next", "reviews the answer next"],
  ])
  const waiting = section(block, "waiting")
  expect(waiting?.kind === "rows" && waiting.rows[0]?.note).toBe("changes asked")
  expect(waiting?.kind === "rows" && waiting.rows[0]?.detail).toBe(
    "merges into main, then the plan lands",
  )
})

test("an active feedback round before delivery.round or while starting stays working", () => {
  const preRound = only(
    nowView(
      inputs({
        plans: [
          plan("0001-a", {
            execution: "running",
            checkpoint: saved("0001-a", { phase: "review", delivery: DELIVERY }),
            tasks: [task("t1", { status: "done" })],
          }),
        ],
        runs: [run("0001-a", { integration: stage("fix") })],
      }),
      NOW,
    ),
  )
  expect([preRound.state, preRound.headline, preRound.sentence]).toEqual([
    "working",
    "Answering review",
    "request #41 · answering the review",
  ])
  expect(cardsOf(preRound, "working")).toHaveLength(1)

  const startingCheck = only(
    nowView(
      inputs({
        plans: [
          plan("0001-a", {
            execution: "starting",
            checkpoint: saved("0001-a", { phase: "review", delivery: DELIVERY }),
            tasks: [task("t1", { status: "done" })],
          }),
        ],
      }),
      NOW,
    ),
  )
  expect([startingCheck.state, startingCheck.headline, startingCheck.sentence]).toEqual([
    "working",
    "Checking request",
    "Looking at the request.",
  ])
})
