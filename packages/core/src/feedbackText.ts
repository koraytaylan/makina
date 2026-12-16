/**
 * What a feedback round writes: the comments it posts on the request and the reports it gives the
 * invoking conversation. A comment never quotes a note back and never holds a token, a remote URL
 * or a local path outside the repository.
 */
import { compareCodeUnits } from "./compare.ts"
import { countOf } from "./countText.ts"
import { printableExcerpt } from "./excerpt.ts"
import { DELIVERED_REPORT_PREFIX } from "./factoryDelivery.ts"
import type { ReviewNote } from "./forge.ts"
import { shortOid } from "./git.ts"
import { postedRoleText } from "./intakeText.ts"

/** Longest author name a comment names. */
const MAX_COMMENT_AUTHOR_CHARACTERS = 60

/** Which round this is of the request's budget, as every text names it. */
interface RoundCount {
  /** The round's number, from one. */
  readonly round: number
  /** `caps.review_rounds`. */
  readonly budget: number
}

/** `feedback round 2 of 5`. */
function roundName(count: RoundCount): string {
  return `feedback round ${count.round} of ${count.budget}`
}

/** The people whose notes a round answers, in a stable order, each bounded and printable. */
function authorList(notes: readonly ReviewNote[]): string {
  const authors = [...new Set(notes.map((note) => note.author))]
    .toSorted(compareCodeUnits)
    .map((author) => `@${printableExcerpt(author, MAX_COMMENT_AUTHOR_CHARACTERS)}`)
  return `${authors.join(", ")} (${countOf(notes.length, "note")})`
}

/**
 * How a person carries on after the feedback stopped being answered, as a comment says it. A comment
 * names neither the tool nor its commands: the run's own report tells the person at the machine.
 */
function personContinues(slug: string): string {
  return `A person continues: answer the feedback by hand, or resume the plan ${slug}.`
}

/** What the saved round proves about the pushed answer, independent of later settings. */
function reviewedAnswer(combinedTreeProof: boolean | undefined): string {
  if (combinedTreeProof === undefined) {
    return "after an independent review (the saved round did not record its verification scope)"
  }
  if (combinedTreeProof) {
    return "after an independent review and the final plan gates passed"
  }
  return "after an independent review without a combined-tree proof"
}

/**
 * The comment of a round whose answer was pushed: the commit, whose notes it answers, and what
 * changed. A round carried on after an interruption no longer holds its notes or its architect's
 * report, and its comment says so instead of naming nobody and nothing.
 */
function answeredComment(
  root: string,
  facts: RoundCount & {
    combinedTreeProof?: boolean | undefined
    head: string
    branch: string
    notes: readonly ReviewNote[]
    report: string
  },
): string {
  const pushed = `The review feedback is answered in ${roundName(facts)}: commit ${shortOid(facts.head)} on ${facts.branch}, ${reviewedAnswer(facts.combinedTreeProof)}.`
  if (facts.notes.length === 0) {
    return `${pushed}\n\nThe round was carried on after an interruption, so this comment does not repeat whose notes it answers or the architect's report; the commit holds the changes.`
  }
  return [
    pushed,
    `It answers the notes of ${authorList(facts.notes)}.`,
    `What changed:\n${postedRoleText(root, facts.report)}`,
  ].join("\n\n")
}

/** The comment of a round that could not answer: why, that nothing was pushed, and what a person does. */
function unansweredComment(
  root: string,
  slug: string,
  facts: RoundCount & { reason: string },
): string {
  return [
    `The review feedback could not be answered in ${roundName(facts)}: ${postedRoleText(root, facts.reason)}`,
    `Nothing was pushed. ${personContinues(slug)}`,
  ].join("\n\n")
}

/** The comment of a request whose rounds are spent. */
function budgetSpentComment(slug: string, budget: number): string {
  return `This request has spent its ${countOf(budget, "feedback round")}, so this feedback is not answered. A person continues: answer it by hand, or raise the cap on feedback rounds and resume the plan ${slug}.`
}

/** The report of a round whose answer was pushed and whose request is in review again. */
function roundDeliveredReport(
  slug: string,
  facts: RoundCount & {
    combinedTreeProof?: boolean | undefined
    request: string
    head: string
    branch: string
    baseBranch: string
  },
): string {
  return `${DELIVERED_REPORT_PREFIX}plan ${slug} — ${facts.request} updated by ${roundName(facts)}: ${shortOid(facts.head)} pushed to ${facts.branch} ${reviewedAnswer(facts.combinedTreeProof)}; it lands on ${facts.baseBranch} when the request is merged`
}

export type { RoundCount }
export { answeredComment, budgetSpentComment, roundDeliveredReport, roundName, unansweredComment }
