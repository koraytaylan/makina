/** The comments a feedback round posts: an architect's own words reach the request in the form a role's words are posted in. */
import { expect, test } from "bun:test"
import { answeredComment, unansweredComment } from "../src/feedbackText.ts"
import { COMMIT_OID_LENGTH } from "./checkpointFixtures.ts"

const ZERO_WIDTH_SPACE = "​"
const ROUND = { round: 1, budget: 3 }
const HEAD = "a".repeat(COMMIT_OID_LENGTH)

test("the architect's report is posted without a name the forge would notify, a local path or a URL credential", () => {
  const note = { id: "1", author: "ada", body: "Rename it", at: "2026-01-01T00:00:00Z" }
  const report = "Renamed it as @ada asked; see /repo/src/a.ts and thank @all"
  const text = answeredComment("/repo", {
    ...ROUND,
    head: HEAD,
    branch: "plan/0001-a",
    notes: [note],
    report,
  })
  expect(text).toEndWith(
    `What changed:\nRenamed it as @${ZERO_WIDTH_SPACE}ada asked; see src/a.ts and thank @${ZERO_WIDTH_SPACE}all`,
  )
})

test("a feedback comment states the combined-tree proof recorded when the answer was accepted", () => {
  const facts = { ...ROUND, head: HEAD, branch: "plan/0001-a", notes: [], report: "" }
  expect(answeredComment("/repo", { ...facts, combinedTreeProof: false })).toContain(
    "without a combined-tree proof",
  )
  expect(answeredComment("/repo", facts)).toContain(
    "the saved round did not record its verification scope",
  )
})

test("the reason a round could not answer is posted in the same form", () => {
  const text = unansweredComment("/repo", "0001-a", {
    ...ROUND,
    reason: "the reviewer of @team/core refused it",
  })
  expect(text).toContain(
    `: the reviewer of @${ZERO_WIDTH_SPACE}team/core refused it\n\nNothing was pushed.`,
  )
})

test("a comment holds the names the host made byte for byte: the branch, the plan and a path in a failure's cause", () => {
  const note = { id: "1", author: "ada", body: "Rename it", at: "2026-01-01T00:00:00Z" }
  const answered = answeredComment("/repo", {
    ...ROUND,
    head: HEAD,
    branch: "plan/0003-gh-12-fix",
    notes: [note],
    report: "Done as GH-12 asked",
  })
  expect(answered).toContain(" on plan/0003-gh-12-fix, after an independent review")
  expect(answered).toEndWith(`What changed:\nDone as GH-${ZERO_WIDTH_SPACE}12 asked`)
  const unanswered = unansweredComment("/repo", "0003-gh-12-fix", {
    ...ROUND,
    reason: "the correction changed docs/plans/0003-gh-12-fix/PLAN.md, which GH-12 forbids",
  })
  expect(unanswered).toContain(
    `: the correction changed docs/plans/0003-gh-12-fix/PLAN.md, which GH-${ZERO_WIDTH_SPACE}12 forbids\n\n`,
  )
  expect(unanswered).toEndWith("or resume the plan 0003-gh-12-fix.")
})
