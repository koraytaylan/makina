import { expect, test } from "bun:test"
import { planningFindings } from "../src/planningFindings.ts"
import { planningReviewPrompt } from "../src/planningPrompts.ts"
import { assertReviewEvidence } from "../src/planningReviewFormat.ts"
import type { PlanBrief, PlanningRecord } from "../src/planningTypes.ts"

const briefs: PlanBrief[] = [
  { slug: "math-core", objective: "Provide integer addition", dependsOn: [] },
]
const EMPTY_REVIEW = JSON.stringify({ findings: [] })
const ACCEPTING_REVIEW = JSON.stringify({ verdict: "ACCEPT", findings: [] })
const UNFINISHED_ACCEPTANCE = JSON.stringify({ verdict: "ACCEPT" })
const fenced = (payload: string) => `\`\`\`json\n${payload}\n\`\`\``
const before = (words: string) => `${words}\n${EMPTY_REVIEW}`

test("a review is asked for its one JSON object and no other text", () => {
  const record = { plans: briefs } as unknown as PlanningRecord
  expect(planningReviewPrompt(record, "direct")).toContain(
    "Return exactly one JSON object and no other text, bare or in one JSON code fence",
  )
})

test.each([
  { name: "state REJECT", reply: before("I REJECT this plan.") },
  { name: "state REJECTED", reply: `Verdict: REJECTED.\n${fenced(EMPTY_REVIEW)}` },
  { name: "quote the decision word alone", reply: before('Verdict: "REJECT"') },
  {
    name: "state REJECT past a negation the payload ended",
    reply: `I do not\n${EMPTY_REVIEW}\nREJECT`,
  },
  {
    name: "open a sentence with REJECT",
    reply: before("Task 0102 has no owner. REJECT: the plan cannot run."),
  },
  { name: "say the one word", reply: before("Rejected.") },
  { name: "call the plan rejected", reply: before("This plan is rejected.") },
  { name: "say the batch must be REJECTED", reply: before("The batch must be REJECTED.") },
  { name: "say the plan cannot be accepted", reply: before("This plan cannot be accepted.") },
  { name: "call the proposal not acceptable", reply: before("The proposal is not acceptable.") },
  {
    name: "reject in the first person",
    reply: `${EMPTY_REVIEW}\nI reject this plan: task 0102 has no owner.`,
  },
  {
    name: "reject after a negation a conjunction ended",
    reply: before("Task 0102 has no owner, so I cannot but reject this plan."),
  },
  {
    name: "reject between two quoted words",
    reply: before('The "owner" field is missing, so I reject this plan; see "PLAN.md".'),
  },
  { name: "reject in a contracted first person", reply: before("I'm rejecting this plan.") },
  { name: "cannot accept in the first person", reply: before("I cannot accept this plan.") },
  { name: "do not accept in the first person", reply: before("I do not accept.") },
  { name: "negate the ACCEPT token", reply: before("This review cannot ACCEPT the plan.") },
  { name: "label a verdict that does not accept", reply: before("Verdict: rejected") },
  { name: "label a verdict that is not approved", reply: before("Verdict: not approved") },
  {
    name: "label a decision that leaves it open",
    reply: before("Decision: pass or reject pending the owner's review"),
  },
  { name: "label a decision that does not accept", reply: before("**Decision:** needs work") },
  {
    name: "state a decision that does not accept",
    reply: before("Task 0102 has no owner. My decision is to send the plan back."),
  },
  {
    name: "label a blocking finding",
    reply: before("Finding (high): task 0102 has no owner."),
  },
  {
    name: "introduce a finding by its severity",
    reply: before("High: the plan has no rollback step."),
  },
  {
    name: "head the findings by their severity",
    reply: before("Blockers: task 0102 has no owner."),
  },
  { name: "name a finding's severity", reply: before("Severity: high. Task 0102 has no owner.") },
  {
    name: "number a finding under its severity",
    reply: before("1. [HIGH] task 0102 has no owner"),
  },
  {
    name: "number a finding before its severity",
    reply: before("- Finding 2 (medium): no rollback step."),
  },
  {
    name: "count a blocking finding the payload lacks",
    reply: before("Critical: 0, High: 2, Medium: 0"),
  },
])("empty findings beside words that $name are not acceptance", ({ reply }) => {
  expect(() => planningFindings(reply, briefs)).toThrow(
    "planning review rejected without a findings entry",
  )
})

test.each([
  { name: "say they do not reject", reply: before("I do not reject this plan.") },
  { name: "negate the REJECT token", reply: before("I do not REJECT this plan.") },
  { name: "find nothing to reject", reply: before("Nothing to reject.") },
  {
    name: "see no reason to reject",
    reply: `${EMPTY_REVIEW}\nI see no reason to reject this plan.`,
  },
  {
    name: "quote plan text",
    reply: before('Task 0101 says "reject unknown keys", which its check proves.'),
  },
  {
    name: "quote plan text as code",
    reply: `\`critical: reject malformed input\` is what PLAN.md states.\n${fenced(EMPTY_REVIEW)}`,
  },
  {
    name: "name severities without labeling a finding",
    reply: before("No medium-or-higher findings. 0 high findings."),
  },
  { name: "count no finding of any severity", reply: before("Critical: 0, High: 0, Medium: 0") },
  {
    name: "name a severity that has no finding",
    reply: before("High: none. Medium: no findings. Critical: \u2014"),
  },
  { name: "describe what the plan rejects", reply: before("The parser rejects unknown keys.") },
  {
    name: "describe what a task makes its code reject",
    reply: before("Task 0101 makes the validator reject malformed input."),
  },
  {
    name: "describe what the plan does not accept",
    reply: before("The loader does not accept an empty file."),
  },
  {
    name: "describe what the reviewer checked the plan rejects",
    reply: before("I confirmed it rejects unknown keys."),
  },
  {
    name: "describe a decision and a verdict of the plan",
    reply: before("The design decision is recorded. Task 0103 changes how a verdict is parsed."),
  },
  {
    name: "label a verdict that accepts",
    reply: before("Verdict: ACCEPT. The parser rejects unknown keys."),
  },
  {
    name: "describe what returns the REJECT token",
    reply: before("The host returns REJECT when a field is missing."),
  },
  {
    name: "quote the REJECT token in a description",
    reply: before("Task 0102 maps `REJECT` to a retry."),
  },
  {
    name: "describe what happens to rejected input",
    reply: before("Rejected inputs are logged by task 0102."),
  },
  {
    name: "describe when a change is rejected",
    reply: before("Task 0102 ensures the change is rejected when the key is unknown."),
  },
  {
    name: "describe what the software rejects as we",
    reply: before("We reject unknown keys before parsing."),
  },
  {
    name: "describe what the software does not accept as we",
    reply: before("We don't accept empty files in the loader."),
  },
  {
    name: "describe a risk by its severity",
    reply: before("The risk (high) is mitigated by tests.\nThe risk is medium: tests cover it."),
  },
  { name: "name the highest severity found", reply: before("Highest severity: medium") },
  { name: "label a verdict that approves", reply: before("Verdict: Approved") },
  { name: "label a verdict in a word only a status accepts in", reply: before("Verdict: done") },
  {
    name: "state a decision to accept",
    reply: before("My decision is to accept the plan as written."),
  },
  { name: "have no concern about acceptance", reply: before("We have no acceptance concerns.") },
  { name: "label the payload itself", reply: `My verdict:\n${fenced(EMPTY_REVIEW)}` },
  { name: "write a status field outside any block", reply: before('"status": "pending"') },
])("empty findings beside words that $name remain acceptance", ({ reply }) => {
  expect(planningFindings(reply, briefs)).toEqual([])
})

test("a low observation is judged by its declared severity, never by the words of its message", () => {
  for (const message of [
    "critical: reject",
    'Task 0101 says "REJECT the request"; the wording is cosmetic.',
  ]) {
    const reply = { findings: [{ severity: "low", plan: briefs[0].slug, message }] }
    expect(planningFindings(JSON.stringify(reply), briefs)).toEqual([])
  }
})

test("a status is a decision only as a field of the review payload itself", () => {
  const observation = { severity: "low", plan: briefs[0].slug, message: "Nit.", status: "open" }
  expect(planningFindings(JSON.stringify({ findings: [observation] }), briefs)).toEqual([])
  expect(
    planningFindings(JSON.stringify({ plan: { status: "pending" }, findings: [] }), briefs),
  ).toEqual([])
  expect(() =>
    planningFindings(JSON.stringify({ status: "changes requested", findings: [] }), briefs),
  ).toThrow("planning review rejected without a findings entry")
})

test.each([
  { status: "COMPLETE" },
  { status: "done" },
  { verdict: "accepted" },
  { approved: "yes" },
  { decision: "LGTM" },
  { verdict: "I ACCEPT this plan" },
  { verdict: "I approve" },
  { review: { verdict: "pass" } },
])("a review that says %j with no finding is acceptance", (decision) => {
  expect(planningFindings(JSON.stringify({ ...decision, findings: [] }), briefs)).toEqual([])
})

test.each([
  { approved: "not yet" },
  { status: "not ok" },
  { status: "in review" },
  { verdict: "done" },
  { decision: "needs another pass" },
  { verdict: "Approved? Not approved." },
])("a review that says %j with no finding is not acceptance", (decision) => {
  expect(() => planningFindings(JSON.stringify({ ...decision, findings: [] }), briefs)).toThrow(
    "planning review rejected without a findings entry",
  )
})

test("a decision field is read from the parsed object, however its key is written", () => {
  for (const reply of [
    `{"\\u0061pproved":false,"findings":[]}`,
    `{"\\u0076erdict":"done","findings":[]}`,
  ]) {
    expect(() => planningFindings(reply, briefs)).toThrow(
      "planning review rejected without a findings entry",
    )
  }
})

test("a decision field written outside any block withholds acceptance beside a valid payload", () => {
  const reply = `"decision": "NEEDS_WORK"\n${fenced(EMPTY_REVIEW)}`
  expect(() => planningFindings(reply, briefs)).toThrow(
    "planning review rejected without a findings entry",
  )
})

test.each([
  {
    name: "a status that does not accept",
    original: JSON.stringify({ verdict: "ACCEPT", status: "changes requested" }),
    corrected: JSON.stringify({ verdict: "ACCEPT", status: "changes requested", findings: [] }),
  },
  {
    name: "a labeled decision that does not accept",
    original: `Decision: needs work\n${UNFINISHED_ACCEPTANCE}`,
    corrected: ACCEPTING_REVIEW,
  },
  {
    name: "a first person that does not accept",
    original: `I do not accept this plan.\n${UNFINISHED_ACCEPTANCE}`,
    corrected: ACCEPTING_REVIEW,
  },
])("format correction cannot discard a rejection from $name", ({ original, corrected }) => {
  expect(() => assertReviewEvidence(original, corrected, briefs)).toThrow(
    "planning review format correction discarded a rejection",
  )
})

test("format correction reads the words beside an accepting payload as a review does", () => {
  for (const words of [
    "The parser rejects unknown keys.",
    "The loader does not accept an empty file.",
    "Critical: 0, High: 0, Medium: 0",
  ]) {
    expect(() =>
      assertReviewEvidence(`${words}\n${UNFINISHED_ACCEPTANCE}`, ACCEPTING_REVIEW, briefs),
    ).not.toThrow()
  }
})

test("today's reading: a reply with no payload keeps the strict reading in its format correction", () => {
  expect(() => assertReviewEvidence("ACCEPT. Nothing to reject.", EMPTY_REVIEW, briefs)).toThrow(
    "planning review format correction discarded a rejection",
  )
})
