/** Plan amendment packets: task plan blockers sent to the amendment architect, and what a repair is told of in-run amendments. */

import { expect, test } from "bun:test"
import { taskPlanAmendmentPacket } from "../src/promptsAmendment.ts"
import { repairPacket } from "../src/promptsRepair.ts"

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

test("repair agents are told up front to carry a saved run's in-run amendments into a record they change", () => {
  const packet = repairPacket({ root: "/repo", instructions: "", toolCalling: "code-mode" })
  expect(packet).toContain(
    "carry every record file those amendments changed, with their AUTHORIZATION.md entries, into the published record in the same pass",
  )
})
