import { expect, test } from "bun:test"
import { planningReviewPrompt } from "../src/planningPrompts.ts"
import type { PlanningRecord } from "../src/planningTypes.ts"
import { unresolvedPacketLinkIssues } from "../src/planValidate.ts"

test("PLAN.md links name only packets that exist, in either link spelling", () => {
  const plan = "- [a](tasks/0101-a.md)\n- [b](./tasks/0102-b.md)\n- [c](tasks/0103-c.md#proof)\n"
  expect(unresolvedPacketLinkIssues(plan, ["0101-a.md", "0103-c.md"])).toEqual([
    "PLAN.md links tasks/0102-b.md, which is not a task packet",
  ])
  expect(unresolvedPacketLinkIssues("no links here", [])).toEqual([])
})

test("the integration review verifies cross-plan references against the producing plan", () => {
  const record = {
    plans: [
      { slug: "0020-seam", objective: "seam", dependsOn: [] },
      { slug: "0021-directory", objective: "directory", dependsOn: ["0020-seam"] },
    ],
  } as unknown as PlanningRecord
  const prompt = planningReviewPrompt(record, "direct")
  expect(prompt).toContain("verify every cross-plan reference")
  expect(prompt).toContain("blocking finding against the consuming plan")
})
