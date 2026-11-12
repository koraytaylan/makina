/** Plan amendment packets: integration findings and task plan blockers sent to the amendment architect. */

import { expect, test } from "bun:test"
import { taskPlanAmendmentPacket } from "../src/promptsAmendment.ts"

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
    "append one entry to the authorization record at docs/plans/0001-add-proof/AUTHORIZATION.md",
  )
  expect(packet).toEndWith("Plan contract blocker: the bound contradicts the frozen frame")
})
