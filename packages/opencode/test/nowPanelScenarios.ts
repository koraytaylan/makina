/**
 * The states of the run panel's tests: each one the inputs a checkout in that state would load, written
 * as plain data with the core fixtures, so a render test draws the real Now view of them. The clock is
 * the fixtures' `NOW`, which the render tests set as the system time.
 */

import type { NowViewInputs } from "@makina/core/nowViewInputs.ts"
import {
  agent,
  inputs,
  NOW,
  OID_LENGTH,
  plan,
  reading,
  record,
  run,
  saved,
  stage,
  task,
} from "@makina/core/test/nowViewFixture.ts"
import { CARD_START, sampleRow } from "@makina/core/test/workCardFixture.ts"

/** The widths every state is drawn at: a wide panel, and the narrow reference. */
const WIDE = 60
const NARROW = 33
const WIDTHS = [WIDE, NARROW] as const

/** How long ago a reviewer began, and how long a reader has been at work. */
const REVIEWER_AGE = 5000
const READERS_START = 6000
const ITEM_READ_IN = 5000
const READY_AGE = 600_000
const LANDED_IN = 120_000
const GATE_START_AGE = 90_000
const GATE_END_AGE = 40_000
const ACTIVITY_AGE = 60_000
const NEXT_LOOK_IN = 42_000

/** The request a delivered plan was opened as. */
const DELIVERY = {
  forge: "github",
  number: 41,
  url: "https://forge.example/41",
  branch: "plan/0001-a",
  head: "a".repeat(OID_LENGTH),
  rounds: 0,
} as const

/** A reading of item 128 with a reader replaced, a task read again and a task left out. */
function readingInputs(): NowViewInputs {
  return inputs({
    workCards: [
      reading(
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
      ),
    ],
    intake: [record("128", { title: "Usage chart", state: "planning", left: ["131"] })],
  })
}

/** The readers of an item of eleven sub-items, all at work: the case the panel once said nothing about. */
const READER_COUNT = 11
const FIRST_READER = 200

function elevenReadersInputs(): NowViewInputs {
  const readers = Array.from({ length: READER_COUNT }, (_, index) =>
    sampleRow(`task:${FIRST_READER + index}`, {
      name: `${FIRST_READER + index} Part ${index + 1}`,
      state: "running",
      startedAt: CARD_START + READERS_START,
    }),
  )
  return inputs({
    workCards: [reading({ item: "128", title: "Usage chart" }, readers)],
    intake: [record("128", { title: "Usage chart", state: "planning" })],
  })
}

/** A plan of two tasks read from item 128, awaiting a person's approval. */
function approvalInputs(): NowViewInputs {
  return inputs({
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
        title: "Usage chart",
        state: "ready",
        branch: "plans/usage",
        plans: ["0001-a"],
        parts: ["129", "130"],
        savedAt: NOW - READY_AGE,
      }),
    ],
  })
}

/** Three tasks at work: one in a scoped review beside a gate that waits for a slot, one developing, one gating. */
function implementingInputs(): NowViewInputs {
  return inputs({
    plans: [
      plan("0001-a", {
        execution: "running",
        checkpoint: saved("0001-a", { phase: "running" }),
        tasks: [
          task("t1", { status: "done", elapsedMs: LANDED_IN }),
          task("t2", { status: "in_review" }),
          task("t3", { status: "in_progress" }),
          task("t4", { status: "in_progress" }),
          task("t5", { dependsOn: ["t2"] }),
        ],
      }),
    ],
    runs: [
      run("0001-a", {
        t2: stage("review", {
          note: "round 2",
          model: "opus",
          agents: [
            agent("r1", { role: "reviewer", note: "scope 1 of 2", at: NOW - REVIEWER_AGE }),
            agent("g1", { kind: "gate", role: "lint", state: "queued" }),
          ],
        }),
        t3: stage("develop", { note: "attempt 1", agents: [agent("d1", { role: "developer" })] }),
        t4: stage("gates", {
          note: "task tier",
          agents: [agent("g2", { kind: "gate", role: "tests" })],
        }),
      }),
    ],
  })
}

/** The final gates of a plan whose two tasks landed: one gate passed, one failed and an architect correcting it. */
function finalGatesInputs(): NowViewInputs {
  const gates = run("0001-a", {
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
  return inputs({
    plans: [
      plan("0001-a", {
        execution: "running",
        checkpoint: saved("0001-a", { phase: "integrating" }),
        tasks: [task("t1", { status: "done" }), task("t2", { status: "done" })],
      }),
    ],
    runs: [
      {
        ...gates,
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
  })
}

/** A plan under its automatic repair. */
function repairInputs(): NowViewInputs {
  return inputs({
    plans: [
      plan("0001-a", {
        execution: "repairing",
        checkpoint: saved("0001-a", { phase: "failed", failureReason: "gate lint failed" }),
        tasks: [task("t1", { status: "done" }), task("t2", { status: "failed" })],
      }),
    ],
    runs: [
      run("0001-a", {
        repair: stage("repair", { note: "pass 1", agents: [agent("a1", { role: "architect" })] }),
      }),
    ],
  })
}

/** A run that failed on its second task. */
function failedInputs(): NowViewInputs {
  return inputs({
    plans: [
      plan("0001-a", {
        execution: "failed",
        checkpoint: saved("0001-a", {
          phase: "failed",
          failureReason: "task t2 failed its review",
        }),
        tasks: [task("t1", { status: "done" }), task("t2", { status: "failed" })],
      }),
    ],
    runs: [
      run("0001-a", {
        t2: stage("failed", { log: [{ kind: "output", text: "bun test: 2 failed", at: NOW }] }),
      }),
    ],
  })
}

/** A plan delivered as a request that awaits its review, owned by item 128. */
function inReviewInputs(): NowViewInputs {
  return inputs({
    plans: [
      plan("0001-a", {
        execution: "in review",
        checkpoint: saved("0001-a", { phase: "review", delivery: DELIVERY }),
        tasks: [task("t1", { status: "done" })],
      }),
    ],
    intake: [record("128", { title: "Usage chart", plans: ["0001-a"] })],
    settings: { delivers: true, selection: "x" },
  })
}

/** Nothing running, the watch on and its last step known. */
function watchingInputs(): NowViewInputs {
  return inputs({
    watch: {
      kind: "on",
      since: NOW,
      now: "waiting for work",
      last: "read #128",
      nextLookAt: NOW + NEXT_LOOK_IN,
    },
    settings: { delivers: false, selection: "GitHub issues of owner/name labeled makina" },
  })
}

/** Nothing running and no watch. */
function restInputs(): NowViewInputs {
  return inputs()
}

/** An item whose reading was interrupted and that waits for the watch, which is off. */
function forWatchInputs(): NowViewInputs {
  return inputs({ intake: [record("1", { state: "planning" })] })
}

/** Auto mode on with nothing else under way. */
function autoRestInputs(): NowViewInputs {
  return inputs({ auto: true })
}

/** Auto mode on while a run is under way. */
function autoRunInputs(): NowViewInputs {
  return { ...implementingInputs(), auto: true }
}

/** Every state with the words its drawing must show at both widths. */
const SCENARIOS: readonly {
  name: string
  make: () => NowViewInputs
  needles: readonly string[]
}[] = [
  { name: "a reading", make: readingInputs, needles: ["Reading", "#129", "Export it"] },
  {
    name: "an approval that waits",
    make: approvalInputs,
    needles: ["Approve the plan", "▸ approve  /makina-approve"],
  },
  {
    name: "an implementing run",
    make: implementingInputs,
    needles: ["tasks landed", "reviewer", "lint"],
  },
  {
    name: "final gates with a correction",
    make: finalGatesInputs,
    needles: ["Final gates", "architect"],
  },
  { name: "a repair", make: repairInputs, needles: ["Repairing by itself", "architect"] },
  {
    name: "a failed run",
    make: failedInputs,
    needles: ["Failed", "task t2 failed its review", "▸ resume  /makina-implement"],
  },
  { name: "a plan in review", make: inReviewInputs, needles: ["in review", "Request #41"] },
  {
    name: "nothing running with a watch",
    make: watchingInputs,
    needles: ["Nothing is running.", "Last: read #128"],
  },
  {
    name: "nothing running",
    make: restInputs,
    needles: ["Nothing is running.", "The watch is off."],
  },
]

export {
  autoRestInputs,
  autoRunInputs,
  elevenReadersInputs,
  forWatchInputs,
  NARROW,
  SCENARIOS,
  WIDE,
  WIDTHS,
}
