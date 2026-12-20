/** The state word, the hint and auto mode's line of the Now view, told from what the view shows. */
import { expect, test } from "bun:test"
import { nowView } from "../src/nowView.ts"
import { WAITING_FOR_CHAT_NOTE } from "../src/planningCard.ts"
import type { WatchView } from "../src/watchView.ts"
import {
  failedPlan,
  inputs,
  inReview,
  NOW,
  plan,
  reading,
  record,
  run,
  stage,
  task,
} from "./nowViewFixture.ts"

const AUTO_LINE = "Auto mode is on: it starts the next plan by itself."
const WORKING = plan("0001-a", {
  execution: "running",
  tasks: [task("t1", { status: "in_progress" })],
})
const WORKING_RUN = run("0001-a", { t1: stage("developing") })
const OWNED = [record("9", { plans: ["0003-c"] })]
const WATCH_ON: WatchView = { kind: "on" }

test("auto mode shows its line and its own state when nothing else is under way", () => {
  const view = nowView(inputs({ auto: true }), NOW)
  expect([view.state, view.auto, view.hint]).toEqual([
    "auto",
    AUTO_LINE,
    "The next plan starts by itself.",
  ])
  expect(view.idle?.lines[0]).toBe(AUTO_LINE)
  expect(view.idle?.lines).not.toContain("The watch is off.")
  expect(nowView(inputs(), NOW).auto).toBeUndefined()
})

test("the state word ranks needs you, working, in review, watching, auto, idle", () => {
  const stateOf = (changes: Parameters<typeof inputs>[0]) => nowView(inputs(changes), NOW).state
  expect(stateOf({ plans: [WORKING, failedPlan("0002-b")], runs: [WORKING_RUN] })).toBe("needs you")
  expect(stateOf({ plans: [WORKING], runs: [WORKING_RUN], auto: true })).toBe("working")
  expect(stateOf({ plans: [inReview("0003-c")], intake: OWNED, auto: true })).toBe("in review")
  expect(stateOf({ watch: WATCH_ON, auto: true })).toBe("watching")
  expect(stateOf({ auto: true })).toBe("auto")
  expect(stateOf({})).toBe("idle")
})

test("needs you: the hint says to choose an action when the first block offers one", () => {
  expect(nowView(inputs({ plans: [failedPlan("0002-b")] }), NOW).hint).toBe(
    "Choose an action to continue.",
  )
  const blocked = inputs({ intake: [record("200", { state: "blocked", cause: "x" })], auto: true })
  expect(nowView(blocked, NOW).hint).toBe("Follow what the block says to continue.")
})

test("working: the hint says to press a task when a card names one, else that nothing needs you", () => {
  expect(nowView(inputs({ plans: [WORKING], runs: [WORKING_RUN] }), NOW).hint).toBe(
    "Press a task to open its log.",
  )
  const starting = plan("0001-a", { execution: "starting" })
  expect(nowView(inputs({ plans: [starting] }), NOW).hint).toBe("Nothing needs you.")
})

test("in review: the hint depends on whether the watch looks", () => {
  const plans = [inReview("0003-c")]
  expect(nowView(inputs({ plans, intake: OWNED }), NOW).hint).toBe(
    "After the request is merged, check it here or start the watch.",
  )
  expect(nowView(inputs({ plans, intake: OWNED, watch: WATCH_ON }), NOW).hint).toBe(
    "Nothing needs you until the request is merged.",
  )
})

test("idle: the hint depends on the watch", () => {
  const hintOf = (watch: WatchView) => nowView(inputs({ watch }), NOW).hint
  expect(hintOf({ kind: "resumes", since: NOW })).toBe("The watch resumes when the host starts.")
  expect(hintOf({ kind: "unverified", cause: "x" })).toBe("Check the watch: /makina-watch status.")
  expect(hintOf({ kind: "unreadable", cause: "x" })).toBe("Check the watch: /makina-watch status.")
  expect(hintOf({ kind: "off" })).toBe("Start a plan, or turn on the watch.")
})

test("repairing: the hint holds for the automatic repair and for one a person started", () => {
  const own = nowView(
    inputs({
      plans: [failedPlan("0001-a")],
      runs: [run("0001-a", { repair: stage("repairing", { note: "pass 1" }) })],
    }),
    NOW,
  )
  expect([own.state, own.hint]).toEqual(["repairing", "Nothing needs you during a repair."])
})

test("auto mode keeps the hint that says to check a watch it cannot verify or read", () => {
  for (const watch of [
    { kind: "unverified", cause: "lock unreadable" },
    { kind: "unreadable", cause: "record unreadable" },
  ] as const) {
    const view = nowView(inputs({ auto: true, watch }), NOW)
    expect([view.state, view.hint]).toEqual(["auto", "Check the watch: /makina-watch status."])
  }
})

test("a view whose only work waits for the chat is not WORKING and does not say nothing needs you", () => {
  const card = reading({
    id: "planning:p",
    kind: "planning",
    title: "Usage chart",
    note: WAITING_FOR_CHAT_NOTE,
  })
  const view = nowView(inputs({ workCards: [card] }), NOW)
  expect(view.state).toBe("idle")
  expect(view.hint).toBe("Nothing is running: the chat's next planning step continues it.")
})
