/**
 * The six states the pane is drawn in, as core views built from the Now view fixtures: a reading with
 * a sub-item left out, an approval that waits, an implementing run with three task cards, the final
 * gates with a correction, a failed run, and nothing running with a watch on.
 */

import type { NowViewInputs } from "@makina/core/nowViewInputs.ts"
import type { NowView } from "@makina/core/nowViewTypes.ts"
import type { FactoryActivity } from "@makina/core/progress.ts"
import {
  agent,
  inputs,
  inReview,
  NOW,
  plan,
  reading,
  record,
  run,
  saved,
  stage,
  task,
} from "@makina/core/test/nowViewFixture.ts"
import { CARD_START, sampleRow } from "@makina/core/test/workCardFixture.ts"
import { viewOf } from "./claudePaneNowLayout.ts"

const READ_MS = 5000
const READERS_START = 6000
const READY_AGE = 600_000
const REVIEWER_AGE = 5000
const LOOK_MS = 42_000
const GATE_START_AGE = 90_000
const GATE_END_AGE = 40_000
const ACTIVITY_AGE = 60_000
const LANDED_IN = 120_000

/** An item read by three readers, one of them replaced, one task read again and one left out. */
function readingView(): NowView {
  const card = reading(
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
        endedAt: CARD_START + READ_MS,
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
  return viewOf(
    inputs({
      workCards: [card],
      intake: [record("128", { title: "Usage chart", state: "planning", left: ["131"] })],
    }),
  )
}

/** An item read into a two-task plan that waits for a person's approval. */
function approvalView(): NowView {
  return viewOf(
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
  )
}

/** The tasks of the implementing run: one landed, one in review, one developing, one waiting, one failed. */
function runTasks() {
  return [
    task("t1", { status: "done", elapsedMs: LANDED_IN }),
    task("t2", { status: "in_review" }),
    task("t3", { status: "in_progress" }),
    task("t4", { status: "in_progress" }),
    task("t5", { dependsOn: ["t2"] }),
  ]
}

/** A run with three task cards at work: a review beside a gate, a developer and one more developer; `changes` adjusts its inputs. */
function implementingView(changes: Partial<NowViewInputs> = {}): NowView {
  const cards = {
    t2: stage("review", {
      note: "round 2",
      model: "opus",
      agents: [
        agent("r1", { role: "reviewer", note: "scope 1 of 2", at: NOW - REVIEWER_AGE }),
        agent("g1", { kind: "gate", role: "lint", state: "queued" }),
      ],
    }),
    t3: stage("develop", { agents: [agent("d1", { role: "developer" })] }),
    t4: stage("gates", { agents: [agent("g2", { kind: "gate", role: "tests" })] }),
  }
  return viewOf(
    inputs({
      plans: [
        plan("0001-a", {
          execution: "running",
          checkpoint: saved("0001-a", { phase: "running" }),
          tasks: runTasks(),
        }),
      ],
      runs: [run("0001-a", cards)],
      ...changes,
    }),
  )
}

/** The final gates of a plan whose tasks landed: one gate passed, one failed and an architect correcting it. */
function gatesView(): NowView {
  const gatesRun = run("0001-a", {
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
  return viewOf(
    inputs({
      plans: [
        plan("0001-a", {
          execution: "running",
          checkpoint: saved("0001-a", { phase: "integrating" }),
          tasks: [task("t1", { status: "done" }), task("t2", { status: "done" })],
        }),
      ],
      runs: [{ ...gatesRun, activity }],
    }),
  )
}

/** A run that failed on a task, with the cause and the last line of the gate's output. */
function failedView(): NowView {
  return viewOf(
    inputs({
      plans: [
        plan("0001-a", {
          execution: "failed",
          checkpoint: saved("0001-a", {
            phase: "failed",
            failureReason: "task t4 failed its review",
          }),
          tasks: [
            task("t1", { status: "done", elapsedMs: LANDED_IN }),
            task("t2", { status: "done" }),
            task("t4", { status: "failed" }),
          ],
        }),
      ],
      runs: [
        run("0001-a", {
          t4: stage("failed", { log: [{ kind: "output", text: "bun test: 2 failed", at: NOW }] }),
        }),
      ],
    }),
  )
}

/** Nothing running, a watch on and the last thing it did. */
function watchingView(): NowView {
  return viewOf(
    inputs({
      watch: {
        kind: "on",
        since: NOW,
        now: "waiting for work",
        last: "read #128",
        nextLookAt: NOW + LOOK_MS,
      },
      settings: { delivers: false, selection: "GitHub issues of owner/name labeled makina" },
    }),
  )
}

/** A delivered plan whose request waits for its review, with the watch off, and items between steps beside it. */
function waitingView(): NowView {
  return viewOf(
    inputs({
      plans: [inReview("0001-a")],
      intake: [
        record("5", { state: "planning" }),
        record("6", { state: "ready", branch: "plans/none" }),
      ],
    }),
  )
}

/** An item the source blocked, with the cause it was blocked for. */
function blockedItemView(): NowView {
  return viewOf(inputs({ intake: [record("200", { state: "blocked", cause: "no such file" })] }))
}

export {
  approvalView,
  blockedItemView,
  failedView,
  gatesView,
  implementingView,
  readingView,
  waitingView,
  watchingView,
}
