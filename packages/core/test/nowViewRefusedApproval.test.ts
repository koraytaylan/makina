/** The block of a batch whose automatic approval the watch could not make. */
import { expect, test } from "bun:test"
import { nowView } from "../src/nowView.ts"
import { cardsOf, inputs, NOW, only, plan, record, task } from "./nowViewFixture.ts"

const BRANCH = "plans/usage"

test("a watch whose own approval was refused needs the person, with the cause and the approval", () => {
  const refused = record("128", {
    state: "ready",
    branch: BRANCH,
    plans: ["0001-a"],
    approvalRetry: { at: NOW + 1, failures: 1, cause: "the base branch has local changes" },
  })
  const view = nowView(
    inputs({
      plans: [plan("0001-a", { staged: true, planningBranch: BRANCH, tasks: [task("t1")] })],
      intake: [refused],
      settings: { delivers: false, selection: "x", approves: "automatic" },
      watch: { kind: "on" },
    }),
    NOW,
  )
  const block = only(view)
  expect([view.state, block.state, block.headline]).toEqual([
    "needs you",
    "needs you",
    "Automatic approval refused",
  ])
  const [card] = cardsOf(block, "needs-you")
  expect(card?.cause).toBe("the base branch has local changes")
  expect(card?.actions.map((action) => action.kind)).toContain("approve")
})
