/** The blocks of a plan's run in the Now view while it works: tasks, the final gates and a repair. */
import { expect, test } from "bun:test"
import { nowView } from "../src/nowView.ts"
import type { FactoryActivity } from "../src/progress.ts"
import { DEAD_PID } from "./factoryProgressFixtures.ts"
import {
  agent,
  cardsOf,
  inputs,
  labelsOf,
  NOW,
  only,
  plan,
  run,
  saved,
  section,
  stage,
  task,
} from "./nowViewFixture.ts"

/** What a landed task cost, and how long ago a reviewer and a gate began. */
const LANDED_IN = 120_000
const REVIEWER_AGE = 5000
const GATE_START_AGE = 90_000
const GATE_END_AGE = 40_000
const ACTIVITY_AGE = 60_000

/** A plan of four tasks: one landed, one in review, one waiting on it, one failed. */
function fourTasks() {
  return [
    task("t1", { status: "done", elapsedMs: LANDED_IN }),
    task("t2", { status: "in_review" }),
    task("t3", { dependsOn: ["t2"] }),
    task("t4", { status: "failed" }),
  ]
}

function scopedReviewView() {
  const record = run("0001-a", {
    t2: stage("review", {
      note: "round 2",
      model: "opus",
      agents: [
        agent("r1", { role: "reviewer", note: "scope 1 of 2", at: NOW - REVIEWER_AGE }),
        agent("g1", { kind: "gate", role: "lint", state: "queued" }),
      ],
    }),
  })
  return nowView(
    inputs({
      plans: [
        plan("0001-a", {
          execution: "running",
          checkpoint: saved("0001-a", { phase: "running" }),
          tasks: fourTasks(),
        }),
      ],
      runs: [record],
    }),
    NOW,
  )
}

test("implementing: a task in a scoped review beside a gate that waits for a slot", () => {
  const view = scopedReviewView()
  const block = only(view)
  expect(view.state).toBe("working")
  expect(block.state).toBe("working")
  expect(block.headline).toBe("Implementing")
  expect(block.rail.steps[block.rail.current]).toBe("implement")
  expect(block.sentence).toBe("1 of 4 tasks landed · 1 running · 1 failed")
  const [card] = cardsOf(block, "working")
  expect(card?.plan).toBe("0001-a")
  expect(card?.task).toBe("t2")
  expect(card?.tag).toBe("02")
  expect(card?.stage).toBe("review")
  expect(card?.who).toBe("round 2 · opus")
  expect(card?.track?.map((step) => step.state)).toEqual(["done", "done", "current", "pending"])
  expect(card?.agents.map((row) => [row.kind, row.name, row.state, row.note])).toEqual([
    ["gate", "lint", "queued", "waiting for a free slot"],
    ["role", "reviewer", "running", "scope 1 of 2"],
  ])
  expect(labelsOf(block, "up-next")).toEqual(["Task t3"])
  expect(labelsOf(block, "done")).toEqual(["Task t1"])
  const done = section(block, "done")
  expect(done?.kind === "rows" && done.rows[0]?.clock).toBe("2:00")
  const failed = section(block, "failed")
  expect(failed?.kind === "rows" && failed.rows.map((row) => [row.label, row.mark])).toEqual([
    ["Task t4", "failed"],
  ])
  const retry = { kind: "retry", label: "retry 04", primary: false } as const
  expect(failed?.kind === "rows" && failed.rows[0]?.actions).toEqual([
    { ...retry, plan: "0001-a", task: "t4", failedCount: 1 },
  ])
  expect(block.sections.map((entry) => entry.id)).toEqual(["working", "failed", "up-next", "done"])
  expect(block.actions).toEqual([{ kind: "stop", label: "stop", primary: false, plan: "0001-a" }])
  expect(view.band?.text).toBe("1 working")
})

/** The final gates of a plan whose two tasks landed: one gate passed, one failed and an architect correcting it. */
function correctedGates() {
  const record = run("0001-a", {
    integration: stage("gates", {
      note: "plan tier",
      agents: [
        agent("g1", {
          kind: "gate",
          role: "tests",
          state: "done",
          startedAt: NOW - GATE_START_AGE,
          at: NOW - GATE_END_AGE,
        }),
        agent("g2", { kind: "gate", role: "lint", state: "failed" }),
        agent("a1", { role: "architect", note: "correcting lint" }),
      ],
    }),
  })
  const activity: FactoryActivity = {
    stage: "gates",
    label: "lint",
    completed: 1,
    total: 3,
    startedAt: NOW - ACTIVITY_AGE,
    updatedAt: NOW,
    lastProgressAt: NOW,
  }
  return nowView(
    inputs({
      plans: [
        plan("0001-a", {
          execution: "running",
          checkpoint: saved("0001-a", { phase: "integrating" }),
          tasks: [task("t1", { status: "done" }), task("t2", { status: "done" })],
        }),
      ],
      runs: [{ ...record, activity }],
    }),
    NOW,
  )
}

test("final gates with a correction: the integration card holds the gates and the architect", () => {
  const block = only(correctedGates())
  expect(block.headline).toBe("Final gates")
  expect(block.rail.steps[block.rail.current]).toBe("gates")
  expect(block.sentence).toBe("1 of 2 passed · 1 being corrected")
  const [card] = cardsOf(block, "working")
  expect(card?.task).toBe("integration")
  expect(card?.title).toBe("Final gates")
  expect(card?.track?.map((step) => [step.name, step.state])).toEqual([
    ["tests", "done"],
    ["lint", "failed"],
  ])
  expect(card?.agents.map((row) => [row.name, row.state])).toEqual([
    ["tests", "done"],
    ["lint", "failed"],
    ["architect", "running"],
    ["reviewer", "next"],
  ])
  expect(card?.agents[3]?.note).toBe("reviews the correction next")
  expect(card?.agents[0]?.clock).toBe("0:50")
  expect(labelsOf(block, "done")).toEqual(["2 tasks landed"])
  expect(labelsOf(block, "up-next")).toEqual([])
})

test("automatic repair: the repair card, what comes after it and the blocker", () => {
  const view = nowView(
    inputs({
      plans: [
        plan("0001-a", {
          execution: "repairing",
          checkpoint: saved("0001-a", { phase: "failed", failureReason: "gate lint failed" }),
          tasks: fourTasks(),
        }),
      ],
      runs: [
        run("0001-a", {
          repair: stage("repair", { note: "pass 1", agents: [agent("a1", { role: "architect" })] }),
        }),
      ],
    }),
    NOW,
  )
  const block = only(view)
  expect(view.state).toBe("repairing")
  expect(block.state).toBe("repairing")
  expect(block.headline).toBe("Repairing by itself")
  expect(block.rail.tone).toBe("repair")
  const [card] = cardsOf(block, "working")
  expect(card?.tone).toBe("repair")
  expect(card?.cause).toBe("Blocker: gate lint failed")
  expect(block.sentence).toBe("gate lint failed")
  expect(block.clock).toBe("10:00")
  expect(card?.agents.map((row) => [row.name, row.state, row.note])).toEqual([
    ["architect", "running", undefined],
    ["reviewer", "next", "reviews the repair next"],
  ])
  expect(card?.track?.map((step) => step.state)).toEqual(["done", "current", "pending", "pending"])
  expect(labelsOf(block, "after-repair")).toEqual(["Task t4", "Task t3"])
  expect(labelsOf(block, "done")).toEqual(["Task t1"])
})

test("a reviewer at work or queued means no faint next row; a card without an architect gets none", () => {
  const view = nowView(
    inputs({
      plans: [
        plan("0001-a", {
          execution: "running",
          checkpoint: saved("0001-a", { phase: "integrating" }),
          tasks: [task("t1", { status: "done" })],
        }),
      ],
      runs: [
        run("0001-a", {
          integration: stage("gates", {
            agents: [
              agent("a1", { role: "architect" }),
              agent("r1", { role: "reviewer", state: "queued" }),
            ],
          }),
          t2: stage("develop", { agents: [agent("a2", { role: "architect" })] }),
        }),
      ],
    }),
    NOW,
  )
  const [card] = cardsOf(only(view), "working")
  expect(card?.agents.map((row) => row.state)).toEqual(["running", "queued"])
})

test("final gates without gate rows keep the activity wording", () => {
  const view = nowView(
    inputs({
      plans: [
        plan("0001-a", {
          execution: "running",
          checkpoint: saved("0001-a", { phase: "integrating" }),
          tasks: [task("t1", { status: "done" })],
        }),
      ],
      runs: [
        {
          ...run("0001-a", { integration: stage("gates") }),
          activity: {
            stage: "gates",
            label: "lint",
            completed: 1,
            total: 3,
            startedAt: NOW - ACTIVITY_AGE,
            updatedAt: NOW,
            lastProgressAt: NOW,
          },
        },
      ],
    }),
    NOW,
  )
  expect(only(view).sentence).toBe("Final plan gates 2/3")
})

test("a run of a plan no item owns walks implement, gates and landed", () => {
  const view = nowView(
    inputs({
      plans: [
        plan("0001-a", {
          execution: "running",
          checkpoint: saved("0001-a", { phase: "running" }),
          tasks: [task("t1")],
        }),
      ],
      settings: { delivers: true, selection: "x" },
    }),
    NOW,
  )
  const block = only(view)
  expect(block.rail.steps).toEqual(["implement", "gates", "in review", "landed"])
  expect(block.subject.label).toBeUndefined()
  expect(block.subject.aside).toBe("0001-a")
})

test("an integration card from a dead writer PID does not present as a live run", () => {
  const deadRecord = {
    writer: { pid: DEAD_PID, startedAt: NOW - ACTIVITY_AGE },
    cards: { integration: stage("gates", { agents: [agent("g1", { kind: "gate" })] }) },
    recent: [],
  }
  const deadPlan = plan("0001-a", {
    execution: "stopped",
    checkpoint: saved("0001-a", { phase: "integrating" }),
    tasks: [task("t1", { status: "done" })],
  })
  const deadView = nowView(
    inputs({ plans: [deadPlan], runs: [{ slug: "0001-a", record: deadRecord }] }),
    NOW,
  )
  expect(only(deadView).headline).toBe("Stopped")
  expect(cardsOf(only(deadView), "working")).toEqual([])
})
