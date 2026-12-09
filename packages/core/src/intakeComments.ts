/**
 * The comments intake posts on a tracker item. They tell the item's readers what happens to it and
 * never name the tool that posts them, one of its commands or one of its files: the people who
 * follow a ticket follow the work, and a person at the machine reads the commands in the
 * conversation's notices.
 */
import { countOf } from "./countText.ts"
import type { PlanningQuestion } from "./planningQuestion.ts"

/** When a blocked item is planned again: once what its digest covers differs. */
const RETAKEN_ON_CHANGE =
  "It is taken again once its title, its description or one of its sub-items changes."

/** The comment on an item that was taken. */
const TAKEN_COMMENT =
  "This item is taken and is being planned. Its plans are recorded in the repository; their progress is posted here."

/** One decision and the answer intake gave it. */
interface AnsweredDecision {
  readonly question: PlanningQuestion
  readonly answer: string
}

function decisionList(decisions: readonly AnsweredDecision[]): string {
  if (decisions.length === 0) {
    return "Planning asked no decisions."
  }
  const lines = decisions.map(({ question, answer }) => `- ${question.question} → ${answer}`)
  return `Planning's decisions, each answered with the option it recommended:\n${lines.join("\n")}`
}

/**
 * The comment on an item whose planning made a reviewed branch. `branch` and `plans` are names the
 * host made and are shown as they are; each decision's question and answer are a planning role's
 * words, already in the form such words are posted in.
 */
function readyComment(
  branch: string,
  plans: readonly string[],
  decisions: readonly AnsweredDecision[],
  automatic: boolean,
): string {
  let next = "The plans are implemented once a person has approved them."
  if (automatic) {
    next = "The plans are approved now and implemented next."
  }
  return [
    `This item is planned on branch ${branch}: ${plans.join(", ")}.`,
    decisionList(decisions),
    next,
  ].join("\n\n")
}

/** The comment on an item whose plans are approved. */
function approvedComment(branch: string, plans: readonly string[]): string {
  return `The plans for this item are approved (${branch}): ${plans.join(", ")}. They are implemented next, and this item is closed when every one of them is complete.`
}

/**
 * The comment on an item that could not be planned; `cause` is already in the form it is posted in:
 * the host's own form, or a role's when the cause may hold a planning role's words.
 */
function blockedComment(cause: string): string {
  return `This item could not be planned: ${cause}\n\n${RETAKEN_ON_CHANGE}`
}

function wereClosed(count: number): string {
  if (count === 1) {
    return "was"
  }
  return "were"
}

/** The comment on an item whose plans are complete, counting the sub-items closed with it. */
function completionComment(plans: readonly string[], parts: readonly string[]): string {
  const completed = `Every plan of this item is complete: ${plans.join(", ")}.`
  if (parts.length === 0) {
    return completed
  }
  return `${completed} Its ${countOf(parts.length, "sub-item")} ${wereClosed(parts.length)} closed with it.`
}

export type { AnsweredDecision }
export {
  approvedComment,
  blockedComment,
  completionComment,
  RETAKEN_ON_CHANGE,
  readyComment,
  TAKEN_COMMENT,
}
