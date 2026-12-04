/** The comments a feedback round posts: an architect's own words reach the request in the form a role's words are posted in. */
import { expect, test } from "bun:test"
import { answeredComment, unansweredComment } from "../src/feedbackText.ts"
import { HOST_COMMENT_MARK } from "../src/hostComment.ts"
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
    branch: "makina/plan",
    notes: [note],
    report,
  })
  expect(text).toEndWith(
    `What changed:\nRenamed it as @${ZERO_WIDTH_SPACE}ada asked; see src/a.ts and thank @${ZERO_WIDTH_SPACE}all\n\n${HOST_COMMENT_MARK}`,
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
