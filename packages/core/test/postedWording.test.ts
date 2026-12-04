/**
 * What a tracker item or a request is told names the work, never the tool that tells it: no text
 * posted there holds the tool's name, one of its commands or one of its files. The hidden mark a
 * forge's adapter ends a comment with is the one exception; no reader sees it, and no text here
 * carries it.
 */
import { expect, test } from "bun:test"
import { answeredComment, budgetSpentComment, unansweredComment } from "../src/feedbackText.ts"
import {
  approvedComment,
  blockedComment,
  completionComment,
  readyComment,
  TAKEN_COMMENT,
} from "../src/intakeComments.ts"
import { planDeliveredText, taskLandedText } from "../src/planFollowers.ts"
import { COMMIT_OID_LENGTH } from "./checkpointFixtures.ts"

/** The tool's name in any case, which also finds its commands and its settings directory. */
const NAMES_THE_TOOL = /makina/iu
const ROOT = "/repo"
const SLUG = "0001-add-a-flag"
const BRANCH = "plans/add-a-flag"
const ROUND = { round: 2, budget: 5 }
const DECISION = {
  question: { question: "Which width?", header: "Width", options: ["32", "64"], recommended: 1 },
  answer: "64",
}
const NOTE = { id: "1", author: "ada", body: "Rename it", at: "2026-01-01T00:00:00Z" }

test("no comment on a tracker item names the tool, one of its commands or one of its files", () => {
  const task = { slug: SLUG, title: "Add the flag", done: 1, total: 2 }
  const comments = [
    TAKEN_COMMENT,
    readyComment(BRANCH, [SLUG], [DECISION], true),
    readyComment(BRANCH, [SLUG], [], false),
    approvedComment(BRANCH, [SLUG]),
    blockedComment("planning failed: no reviewer answered"),
    completionComment([SLUG], []),
    completionComment([SLUG], ["12", "13"]),
    taskLandedText(ROOT, task),
    taskLandedText(ROOT, { ...task, update: "The command has a flag now." }),
    planDeliveredText({
      slug: SLUG,
      noun: "pull request",
      url: "https://forge.example/acme/widgets/pull/7",
      baseBranch: "main",
    }),
  ]
  expect(comments.filter((comment) => NAMES_THE_TOOL.test(comment))).toEqual([])
})

test("no comment on a request names the tool, and none carries the mark its forge adds", () => {
  const head = "a".repeat(COMMIT_OID_LENGTH)
  const pushed = { ...ROUND, head, branch: `plan/${SLUG}` }
  const comments = [
    answeredComment(ROOT, { ...pushed, notes: [NOTE], report: "Renamed it." }),
    answeredComment(ROOT, { ...pushed, notes: [], report: "" }),
    unansweredComment(ROOT, SLUG, { ...ROUND, reason: "the reviewer refused the answer" }),
    budgetSpentComment(SLUG, ROUND.budget),
  ]
  expect(comments.filter((comment) => NAMES_THE_TOOL.test(comment))).toEqual([])
})

test("a request whose rounds are spent says so for one round and for several", () => {
  const continues = `A person continues: answer it by hand, or raise the cap on feedback rounds and resume the plan ${SLUG}.`
  expect(budgetSpentComment(SLUG, 1)).toBe(
    `This request has spent its 1 feedback round, so this feedback is not answered. ${continues}`,
  )
  expect(budgetSpentComment(SLUG, ROUND.budget)).toBe(
    `This request has spent its 5 feedback rounds, so this feedback is not answered. ${continues}`,
  )
})
