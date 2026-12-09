import { expect, test } from "bun:test"
import { planningFindings } from "../src/planningFindings.ts"
import { assertReviewEvidence, reviewFormatIssue } from "../src/planningReviewFormat.ts"
import type { PlanBrief } from "../src/planningTypes.ts"

const briefs: PlanBrief[] = [
  { slug: "math-core", objective: "Provide integer addition", dependsOn: [] },
]
const EMPTY_REVIEW = JSON.stringify({ findings: [] })
const before = (words: string) => `${words}\n\`\`\`json\n${EMPTY_REVIEW}\n\`\`\``
const UNFINISHED_ACCEPTANCE = JSON.stringify({ verdict: "ACCEPT" })
const ACCEPTING_REVIEW = JSON.stringify({ verdict: "ACCEPT", findings: [] })

const ACCEPTING_WORDS = [
  "Verdict: no blocking issues.",
  "Overall verdict: good to go.",
  "My verdict is that the plan is sound.",
  "Verdict: no blocking findings, ACCEPT.",
  "Decision: ship it.",
  "ACCEPT",
  "Status: complete\nRecommendation: proceed\nOutcome: no blocking issue found",
  "Changes requested: none.",
  "Changes requested: no",
  "No changes requested.",
  "I see no reason to request changes.",
  "Nothing to decline.",
  "I reject nothing in this plan.",
  "Changes requested by the user are captured in task 0103.",
  "I checked the deny rules and the reject path of task 0102.",
  "I did not accept the first draft; this one resolves what I asked for.",
  "The plan rejects unknown keys and doesn't accept empty briefs.",
  "The decision is to reject unknown keys at the boundary.",
  "Outcome of task 0102: rejected input is logged.",
  "Outcome: the loader rejects malformed input.",
  "Decision-table tests reject unknown rows.",
  "The verdict is parsed by task 0103 and rejected when malformed.",
  "I didn't accept the first draft; this one is sound.",
  "I rejected the first draft; this one resolves it.",
  "I sent it back last round; this revision resolves it.",
  "I requested changes last round; they are all made.",
  "Declined requests are logged by task 0104.",
  "Reject this change when the key is unknown, as task 0102 does.",
  "The plan needs no changes.",
  "Recommendation: deny by default in task 0102.",
  "Outcome: rejected input is logged.",
  "Status: the host refuses a start while another run is live.",
  "The change is rejected when the key is unknown.",
  "The draft is not approved until a person approves it.",
  "Verdict: sound as the validator rejects unknown keys.",
  "Verdict: no blockers so ready to implement.",
  "Verdict: no changes requested.",
  "Final answer: nothing to decline.",
]

const REJECTING_WORDS = [
  "Final answer: REJECT",
  "Verdict \u2014 REJECT",
  "Verdict - REJECT",
  "Status: rejected",
  "**Verdict**: **Reject**",
  "Decision: send it back.",
  "Recommendation: request changes",
  "Outcome: changes requested",
  "My final answer is to decline.",
  "Verdict: needs revision",
  "Status: not ready",
  "Not approved yet; the plan lacks a rollback step.",
  "Changes requested: the plan lacks a rollback step.",
  "Request changes.",
  "Declined.",
  "Rejected: task 0102 has no owner.",
  "- Needs work.",
  "I would decline this plan.",
  "I cannot approve this plan.",
  "I must request changes.",
  "This plan is not ready.",
  "The plan isn't ready.",
  "This plan should not be approved.",
  "The plan needs revision.",
  "The verdict is REJECT.",
  "Cannot approve this plan.",
  "Rejecting this plan.",
  "The decision is to reject this plan.",
  "This plan is rejected because task 0102 has no owner.",
  "The batch cannot be approved as written.",
  "Rejected due to the missing owner.",
  "REJECT - task 0102 has no owner.",
]

test.each(ACCEPTING_WORDS)("empty findings beside %j are acceptance", (words) => {
  expect(planningFindings(before(words), briefs)).toEqual([])
  expect(reviewFormatIssue(before(words), briefs)).toBeUndefined()
})

test.each(REJECTING_WORDS)("empty findings beside %j are not acceptance", (words) => {
  expect(() => planningFindings(before(words), briefs)).toThrow(
    "planning review rejected without a findings entry",
  )
})

test("format correction completes an acceptance beside a verdict line that rejects nothing", () => {
  for (const words of ["Verdict: no blocking issues.", "Overall verdict: good to go."]) {
    expect(() =>
      assertReviewEvidence(`${words}\n${UNFINISHED_ACCEPTANCE}`, ACCEPTING_REVIEW, briefs),
    ).not.toThrow()
  }
})

test("format correction cannot discard a rejecting decision stated beside an acceptance", () => {
  for (const words of ["Final answer: REJECT", "Not approved yet; no rollback step."]) {
    expect(() =>
      assertReviewEvidence(`${words}\n${UNFINISHED_ACCEPTANCE}`, ACCEPTING_REVIEW, briefs),
    ).toThrow("planning review format correction discarded a rejection")
  }
})
