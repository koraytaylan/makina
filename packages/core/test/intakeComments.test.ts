/** The comments intake posts on a tracker item, word for word. */
import { expect, test } from "bun:test"
import {
  approvedComment,
  blockedComment,
  completionComment,
  RETAKEN_ON_CHANGE,
  readyComment,
} from "../src/intakeComments.ts"

const BRANCH = "plans/add-a-flag"
const PLANS = ["0001-add-a-flag", "0002-document-it"]
const DECISION = {
  question: {
    question: "Which integer width?",
    header: "Width",
    options: ["32-bit", "64-bit"],
    recommended: 1,
  },
  answer: "64-bit",
}

test("a planned item is told its branch, its plans, planning's decisions and what happens next", () => {
  expect(readyComment(BRANCH, PLANS, [DECISION], true)).toBe(
    [
      `This item is planned on branch ${BRANCH}: 0001-add-a-flag, 0002-document-it.`,
      "Planning's decisions, each answered with the option it recommended:\n- Which integer width? → 64-bit",
      "The plans are approved now and implemented next.",
    ].join("\n\n"),
  )
  expect(readyComment(BRANCH, PLANS, [], false)).toBe(
    [
      `This item is planned on branch ${BRANCH}: 0001-add-a-flag, 0002-document-it.`,
      "Planning asked no decisions.",
      "The plans are implemented once a person has approved them.",
    ].join("\n\n"),
  )
})

test("an approved item is told its plans and when it is closed", () => {
  expect(approvedComment(BRANCH, PLANS)).toBe(
    `The plans for this item are approved (${BRANCH}): 0001-add-a-flag, 0002-document-it. They are implemented next, and this item is closed when every one of them is complete.`,
  )
})

test("a blocked item is told the cause and when it is taken again", () => {
  expect(blockedComment("planning failed: no reviewer answered")).toBe(
    `This item could not be planned: planning failed: no reviewer answered\n\n${RETAKEN_ON_CHANGE}`,
  )
})

test("a completed item is told its plans and how many sub-items were closed with it", () => {
  expect(completionComment(PLANS, [])).toBe(
    "Every plan of this item is complete: 0001-add-a-flag, 0002-document-it.",
  )
  expect(completionComment(PLANS, ["12"])).toBe(
    "Every plan of this item is complete: 0001-add-a-flag, 0002-document-it. Its 1 sub-item was closed with it.",
  )
  expect(completionComment(PLANS, ["12", "13"])).toBe(
    "Every plan of this item is complete: 0001-add-a-flag, 0002-document-it. Its 2 sub-items were closed with it.",
  )
})
