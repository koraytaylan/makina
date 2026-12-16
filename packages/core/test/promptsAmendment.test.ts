/** Plan amendment packets: task plan blockers sent to the amendment architect, and what a repair is told of in-run amendments. */

import { expect, test } from "bun:test"
import { planGuide } from "../src/planGuide.ts"
import { planContract } from "../src/planningPrompts.ts"
import { taskPlanAmendmentPacket } from "../src/promptsAmendment.ts"
import { repairPacket } from "../src/promptsRepair.ts"
import { CHECK_REACH_RULE, DONE_WHEN_RULE } from "../src/promptsRules.ts"

test("task plan amendment packets carry the blocker evidence and the preserved implementation", () => {
  const packet = taskPlanAmendmentPacket({
    planRelPath: "docs/plans/0001-add-proof",
    taskId: "add-proof",
    taskWorktree: "/runs/0001/wt/add-proof",
    evidence: "Plan contract blocker: the bound contradicts the frozen frame",
    authorizationPath: "docs/plans/0001-add-proof/AUTHORIZATION.md",
  })
  expect(packet).toStartWith(
    "You are the host-authorized plan amendment architect for task add-proof",
  )
  expect(packet).toContain(
    "The task's preserved implementation is in /runs/0001/wt/add-proof: read it there, never edit it",
  )
  expect(packet).toContain("When the blocker is an implementation defect instead, make NO change")
  expect(packet).toContain(
    "When a review finding demands what the approved record does not require, or what the record or a check it names rules out, the record's wording allowed that reading: reword the requirement",
  )
  expect(packet).toContain("never reword a requirement for a finding that names a real defect")
  expect(packet).toContain(
    "append one entry to the authorization record at docs/plans/0001-add-proof/AUTHORIZATION.md",
  )
  expect(packet).toEndWith("Plan contract blocker: the bound contradicts the frozen frame")
})

test("repair agents are told the host carries a saved run's untouched in-run amendments, and what replaces one", () => {
  const packet = repairPacket({ root: "/repo", instructions: "", toolCalling: "code-mode" })
  expect(packet).toContain(
    "The host's recovery carries each amended record file you leave untouched into the published record itself",
  )
  expect(packet).toContain("your version replaces the amended one whole")
})

test("a task's checks must cover whole commands and be passable within its touches in every authoring prompt", () => {
  const packet = taskPlanAmendmentPacket({
    planRelPath: "docs/plans/0001-plan",
    taskId: "widget",
    taskWorktree: "/checkout",
    evidence: "the format check fails on a file outside the touches",
    authorizationPath: "/plan/AUTHORIZATION.md",
  })
  expect(CHECK_REACH_RULE).toContain("by editing only its touches")
  expect(DONE_WHEN_RULE).toContain("run the whole command with the same arguments and options")
  for (const text of [packet, planGuide("direct"), planContract("direct")]) {
    expect(text).toContain(CHECK_REACH_RULE)
    expect(text).toContain(DONE_WHEN_RULE)
  }
})
