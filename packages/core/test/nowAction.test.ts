/** What a press on an action of the Now view runs, and the confirmation it asks first. */
import { expect, test } from "bun:test"
import {
  APPROVE_START_FLAG,
  actionCommand,
  actionSteps,
  ITEM_TRACKER_FLAG,
} from "../src/nowAction.ts"
import type { NowAction } from "../src/nowViewTypes.ts"
import { DESTINATION } from "./nowViewFixture.ts"

/** An action of `kind` with the fields it was given. */
function action(kind: NowAction["kind"], fields: Partial<NowAction> = {}): NowAction {
  return { kind, label: kind, primary: false, ...fields }
}

test("each action that runs a command names it with its arguments", () => {
  expect(actionCommand(action("approve", { target: "plans/a" }))).toEqual({
    name: "makina-approve",
    args: "plans/a",
  })
  for (const kind of ["start", "resume", "check"] as const) {
    expect(actionCommand(action(kind, { plan: "0001-a" }))).toEqual({
      name: "makina-implement",
      args: "0001-a",
    })
  }
  expect(actionCommand(action("item", { item: "128", destination: DESTINATION }))).toEqual({
    name: "makina-implement",
    args: "128",
  })
  expect(actionCommand(action("stop", { plan: "0001-a" }))?.args).toBe("0001-a")
  expect(actionCommand(action("retry", { plan: "0001-a", task: "t4" }))).toEqual({
    name: "makina-retry-task",
    args: "0001-a t4",
  })
  expect(actionCommand(action("repair", { target: "planning:b/0001-a" }))).toEqual({
    name: "makina-repair",
    args: "planning:b/0001-a",
  })
})

test("an action that opens a view, or lacks what its command needs, runs nothing", () => {
  expect(actionCommand(action("log", { plan: "0001-a", task: "t1" }))).toBeUndefined()
  expect(actionCommand(action("plans"))).toBeUndefined()
  expect(actionCommand(action("approve"))).toBeUndefined()
  expect(actionCommand(action("retry", { plan: "0001-a" }))).toBeUndefined()
  expect(actionCommand(action("item"))).toBeUndefined()
  expect(actionSteps(action("item", { item: "128" }))).toBeUndefined()
  expect(actionSteps(action("plans"))).toBeUndefined()
  expect(actionSteps(action("check"))).toBeUndefined()
})

test("an approval of one plan offers to approve and start, or to approve only", () => {
  const steps = actionSteps(action("approve", { target: "plans/a", start: true }))
  expect(steps?.question).toBe(
    "Approve plans/a and squash-merge it into the configured base branch?",
  )
  expect(steps?.choices).toEqual([
    { label: "Approve and start ✓", name: "makina-approve", args: `plans/a ${APPROVE_START_FLAG}` },
    { label: "Approve only", name: "makina-approve", args: "plans/a" },
  ])
  expect(steps?.cancel).toBe("Cancel")
  expect(APPROVE_START_FLAG).toBe("--start")
  const plain = actionSteps(action("approve", { target: "plans/a" }))
  expect(plain?.choices).toEqual([
    { label: "Approve it ✓", name: "makina-approve", args: "plans/a" },
  ])
})

test("the other actions ask one question with one confirming choice", () => {
  const asked = (fields: NowAction) => {
    const steps = actionSteps(fields)
    return [
      steps?.question,
      steps?.choices.map((choice) => [choice.label, choice.name, choice.args]),
    ]
  }
  expect(asked(action("start", { plan: "0001-a" }))).toEqual([
    "Start implementing 0001-a?",
    [["Start it ✓", "makina-implement", "0001-a"]],
  ])
  expect(asked(action("resume", { plan: "0001-a" }))[0]).toBe("Resume implementing 0001-a?")
  expect(asked(action("stop", { plan: "0001-a" }))[0]).toBe(
    "Stop 0001-a? Active work is interrupted and landed work is preserved.",
  )
  expect(asked(action("retry", { plan: "0001-a", task: "t4" }))[0]).toBe(
    "Retry t4 of 0001-a? The command checks this task's retry budget. A live run queues only this task. Otherwise the plan resumes and any eligible failed task can retry.",
  )
  expect(asked(action("check", { plan: "0001-a" }))).toEqual([
    "Handle the request for 0001-a? Makina may land a merged request, stop a closed one, or run agents and checks, push changes and post a comment.",
    [["Check and act ✓", "makina-implement", "0001-a"]],
  ])
  expect(asked(action("item", { item: "128", destination: DESTINATION }))).toEqual([
    "Take up #128 on GitHub owner/name at https://github.example/ now? Makina will read and implement it as the settings say.",
    [["Take it up ✓", "makina-implement", `${ITEM_TRACKER_FLAG} ${DESTINATION.tracker} 128`]],
  ])
  expect(asked(action("repair", { target: "planning:b/0001-a" }))[0]).toBe(
    "Review planning:b/0001-a so that it can be approved?",
  )
})
