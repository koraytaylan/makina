/** What the Now view says happens next to a run: its request, a failure that needs a person, a repair and a starting run. */
import { expect, test } from "bun:test"
import { nowView } from "../src/nowView.ts"
import type { NowRow, NowView } from "../src/nowViewTypes.ts"
import { WAITING_FOR_CHAT_NOTE } from "../src/planningCard.ts"
import { REPAIR_WAIT_STAGE } from "../src/repairCard.ts"
import {
  cardsOf,
  DELIVERY,
  failedPlan,
  inputs,
  inReview,
  NOW,
  only,
  plan,
  reading,
  record,
  run,
  saved,
  section,
  stage,
  task,
} from "./nowViewFixture.ts"

const AUTOMATIC_REPAIR_STOP = "stop requested from the automatic repair's own limit"
const OWNED = [record("128", { plans: ["0001-a"] })]
const TOO_LONG = 400
const STOPPING = "Interrupting the work and saving the run."

/** The rows of the first block's request list, or of a quiet list. */
function waitingRows(from: NowView | ReturnType<typeof only>): NowRow[] {
  const found = section(from, "waiting")
  if (found?.kind === "rows") {
    return [...found.rows]
  }
  return []
}

test("a request in review says what looks at it, and offers a look when nothing does", () => {
  const view = nowView(inputs({ plans: [inReview("0001-a")], intake: OWNED }), NOW)
  const [row] = waitingRows(only(view))
  expect(row?.url).toBe("https://forge.example/41")
  expect(row?.actions).toEqual([
    { kind: "check", label: "check it now", primary: false, plan: "0001-a" },
  ])
  const quiet = waitingRows(nowView(inputs({ plans: [inReview("0001-a")] }), NOW))
  expect(quiet[0]?.actions.map((action) => action.kind)).toEqual(["check"])
})

test("a request the watch looks at says what the watch does once it is merged", () => {
  const watch = { kind: "on" } as const
  const item = nowView(inputs({ plans: [inReview("0001-a")], intake: OWNED, watch }), NOW)
  const [row] = waitingRows(only(item))
  expect(row?.detail).toBe("once it is merged into main, the watch lands it and closes the item")
  expect(row?.actions).toEqual([])
  const alone = waitingRows(nowView(inputs({ plans: [inReview("0001-a")], watch }), NOW))
  expect(alone[0]?.detail).toBe("once it is merged into main, the watch lands the plan")
})

test("a request address too long to keep is dropped", () => {
  const url = `https://forge.example/${"x".repeat(TOO_LONG)}`
  const long = inReview("0001-a", {
    checkpoint: saved("0001-a", { delivery: { ...DELIVERY, url } }),
  })
  expect(waitingRows(nowView(inputs({ plans: [long] }), NOW))[0]?.url).toBeUndefined()
})

test("a delivered plan answers a review only while a round is live", () => {
  const sentence = (execution: "starting" | "stop requested", round?: { number: number }) => {
    const delivery = { ...DELIVERY, ...(round !== undefined && { round }) }
    const delivered = inReview("0001-a", {
      execution,
      checkpoint: saved("0001-a", { phase: "review", delivery: delivery as never }),
    })
    return only(nowView(inputs({ plans: [delivered] }), NOW)).sentence
  }
  expect(sentence("starting")).toBe("Looking at the request.")
  expect(sentence("starting", { number: 1 })).toContain("answering the review")
  expect(sentence("stop requested")).toBe(STOPPING)
})

test("a run that needs a person says its next step, and the cause stays on the card", () => {
  const failed = only(nowView(inputs({ plans: [failedPlan("0001-a")] }), NOW))
  expect(failed.sentence).toBe("Resume it, or retry the failed task.")
  expect(cardsOf(failed, "needs-you")[0]?.cause).toContain("task t1 failed")
  const interrupted = plan("0001-a", {
    execution: "interrupted",
    checkpoint: saved("0001-a", { phase: "running" }),
  })
  expect(only(nowView(inputs({ plans: [interrupted] }), NOW)).sentence).toBe(
    "Resume it to continue.",
  )
})

test("a run the automatic repair gave up on, or whose request was closed, says so", () => {
  const gave = only(
    nowView(inputs({ plans: [failedPlan("0001-a", { stopReason: AUTOMATIC_REPAIR_STOP })] }), NOW),
  )
  expect(gave.sentence).toBe(
    "Automatic repair gave up. Resume it, or type /makina-repair 0001-a and what to change.",
  )
  expect(cardsOf(gave, "needs-you")[0]?.title).toBe("Run failed · repair gave up")
  const closed = failedPlan("0001-a", { delivery: { ...DELIVERY, closed: true } })
  expect(only(nowView(inputs({ plans: [closed] }), NOW)).sentence).toBe(
    "The request was closed unmerged. Resume it to deliver it as a new request.",
  )
})

test("an unverified lock is stated as unverified, with the next step", () => {
  const locked = plan("0001-a", {
    execution: "lock unverified",
    checkpoint: saved("0001-a", { phase: "running" }),
  })
  const block = only(nowView(inputs({ plans: [locked] }), NOW))
  expect(block.headline).toBe("Unverified")
  expect(block.sentence).toBe("Stop it if another process still runs it; the cause names its lock.")
})

test("a repair that waits for its next attempt says so", () => {
  const repairing = plan("0001-a", {
    execution: "repairing",
    checkpoint: saved("0001-a", { phase: "failed", failureReason: "task t1 failed" }),
    tasks: [task("t1", { status: "failed" })],
  })
  const waiting = (note?: string) =>
    only(
      nowView(
        inputs({
          plans: [repairing],
          runs: [
            run("0001-a", {
              repair: stage(REPAIR_WAIT_STAGE, { ...(note !== undefined && { note }) }),
            }),
          ],
        }),
        NOW,
      ),
    )
  const block = waiting("next attempt in 2m")
  expect([block.headline, block.rail.tone, block.sentence]).toEqual([
    "Waiting to repair again",
    "wait",
    "next attempt in 2m",
  ])
  expect(waiting().sentence).toBe("The next repair attempt starts by itself.")
})

test("a repair a person started on a failed run is repairing, with a stop and no resume or retry", () => {
  const runs = [run("0001-a", { repair: stage("repairing", { note: "pass 1" }) })]
  const view = nowView(inputs({ plans: [failedPlan("0001-a")], runs }), NOW)
  const block = only(view)
  expect([view.state, block.headline]).toEqual(["repairing", "Repairing"])
  expect(block.sentence).toBe(
    "A repair you started is under way; its outcome arrives in the conversation.",
  )
  expect(cardsOf(block, "working")[0]?.actions.map((action) => action.kind)).not.toContain("resume")
  expect(block.actions).toEqual([{ kind: "stop", label: "stop", primary: false, plan: "0001-a" }])
})

test("a leftover waiting repair card on a failed run does not hide resume or retry actions", () => {
  const runs = [run("0001-a", { repair: stage(REPAIR_WAIT_STAGE, { note: "waits 1m" }) })]
  const view = nowView(inputs({ plans: [failedPlan("0001-a")], runs }), NOW)
  const block = only(view)
  expect([view.state, block.headline]).toEqual(["needs you", "Failed"])
  expect(cardsOf(block, "needs-you")[0]?.actions.map((action) => action.kind)).toContain("resume")
})

test("a run that is starting says what it does before its first task", () => {
  const starting = plan("0001-a", {
    execution: "starting",
    checkpoint: saved("0001-a", { phase: "running" }),
  })
  expect(only(nowView(inputs({ plans: [starting] }), NOW)).sentence).toBe(
    "proving readiness: the preflight and execution witnesses in fresh checkouts",
  )
})

test("a delivered plan keeps its in-review step when the settings no longer deliver", () => {
  const block = only(nowView(inputs({ plans: [inReview("0001-a")], intake: OWNED }), NOW))
  expect(block.rail.steps).toContain("in review")
})

test("a model-led planning waiting for the chat is a wait, not work", () => {
  const card = reading({
    id: "planning:p",
    kind: "planning",
    title: "Usage chart",
    note: WAITING_FOR_CHAT_NOTE,
  })
  const view = nowView(inputs({ workCards: [card] }), NOW)
  const block = only(view)
  expect(view.opens).toEqual([])
  expect([block.state, block.headline, block.rail.tone]).toEqual([
    "working",
    "Planning · idle, waiting for this chat",
    "wait",
  ])
  expect(block.sentence).toBe("No planner is running; the chat's next planning step continues it.")
})
test("starting hides stale task cards, uses Starting headline, and surfaces preflight witness detail", () => {
  const PreflightAge = 60_000
  const view = nowView(
    inputs({
      plans: [
        plan("0001-a", {
          execution: "starting",
          checkpoint: saved("0001-a", { phase: "running" }),
          tasks: [task("t1", { status: "in_progress" })],
        }),
      ],
      runs: [
        {
          ...run("0001-a", { t1: stage("develop") }),
          activity: {
            stage: "preflight",
            label: "unit witness",
            completed: 0,
            total: 2,
            startedAt: NOW - PreflightAge,
            updatedAt: NOW,
            lastProgressAt: NOW,
          },
        },
      ],
    }),
    NOW,
  )
  const block = only(view)
  expect(block.headline).toBe("Starting")
  expect(cardsOf(block, "working")).toEqual([])
  expect(block.sentence).toContain("Readiness proof 1/2")
  expect(block.sentence).toContain("unit witness")
  expect(block.sentence).toContain("1m 0s elapsed")
})

test("a live repair card whose writer process is dead does not keep a resting run in repairing", () => {
  const DeadPid = 999_999_999
  const view = nowView(
    inputs({
      plans: [failedPlan("0001-a")],
      runs: [
        {
          slug: "0001-a",
          record: {
            cards: { repair: stage("repair", { note: "pass 1" }) },
            recent: [],
            writer: { pid: DeadPid, startedAt: NOW },
          },
        },
      ],
    }),
    NOW,
  )
  const block = only(view)
  expect([view.state, block.headline]).toEqual(["needs you", "Failed"])
})

test("a live re-delivery of a plan whose earlier request closed renders task cards rather than in review", () => {
  const redelivery = plan("0001-a", {
    execution: "running",
    checkpoint: saved("0001-a", {
      phase: "running",
      delivery: { ...DELIVERY, closed: true },
    }),
    tasks: [task("t1", { status: "in_progress" })],
  })
  const view = nowView(
    inputs({
      plans: [redelivery],
      runs: [run("0001-a", { t1: stage("develop") })],
    }),
    NOW,
  )
  const block = only(view)
  expect(block.headline).toBe("Implementing")
  expect(block.rail.steps).not.toContain("in review")
  expect(cardsOf(block, "working")).toHaveLength(1)
})

test("a scoped watch follows every request but closes only its own item", () => {
  const detail = (item: string, execution: "in review" | "running") => {
    const view = nowView(
      inputs({
        plans: [inReview("0001-a", { execution })],
        intake: OWNED,
        watch: { kind: "on", item },
      }),
      NOW,
    )
    const [row] = waitingRows(only(view))
    expect(row?.actions).toEqual([])
    return row?.detail
  }
  expect(detail("9", "in review")).toBe(
    "After this watch ends, run /makina-implement 128 to close the item. The watch follows the merge into main.",
  )
  expect(detail("9", "running")).toContain("run /makina-implement 128 to close the item")
  expect(detail("128", "in review")).toContain("closes the item")
  expect(detail("128", "running")).toContain("the item closes by itself")
})
