/** Plan amendment packets: integration findings and task plan blockers sent to the amendment architect. */

import { expect, test } from "bun:test"
import { planAmendmentPacket, taskPlanAmendmentPacket } from "../src/promptsAmendment.ts"
import { finding } from "./promptsFixture.ts"

test("plan amendment packets carry the reviewer's severity and required change and require a recorded authorization", () => {
  const packet = planAmendmentPacket({
    planRelPath: "docs/plans/0001-add-proof",
    round: 2,
    findings: [finding],
    authorizationPath: "docs/plans/0001-add-proof/AUTHORIZATION.md",
  })
  expect(packet).toStartWith("You are the host-authorized plan amendment architect")
  expect(packet).toContain(
    "reported 1 protected plan-record finding; each requires a protected plan-record change",
  )
  expect(packet).toContain("1. Title: Criterion contradicts the frozen contract")
  expect(packet).toContain("   Severity: blocker")
  expect(packet).toContain("   File: docs/plans/0001-add-proof/ARCHITECTURE.md")
  expect(packet).toContain("   Required change: Lower the INV-1 bound to the inner width")
  expect(packet).toContain("   Finding: INV-1 bound exceeds the frame")
  expect(packet).toContain(
    "Amend only a requirement that is genuinely contradictory, infeasible or erroneous",
  )
  expect(packet).toContain("for every finding you do not amend, make NO change for it")
  expect(packet).toContain(
    "append one entry to the authorization record at docs/plans/0001-add-proof/AUTHORIZATION.md",
  )
  expect(packet).toContain("the host discards any plan-record change that is not recorded there")
  expect(packet).toContain("Do not edit implementation files, run Git commands that write")
})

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

test("plan amendment packets number every protected finding with all of its fields", () => {
  const packet = planAmendmentPacket({
    planRelPath: "docs/plans/0001-add-proof",
    round: 3,
    findings: [finding, { title: "Status row repeats the old bound" }],
    authorizationPath: "docs/plans/0001-add-proof/AUTHORIZATION.md",
  })
  expect(packet).toContain("reported 2 protected plan-record findings; each requires")
  expect(packet).toContain(
    [
      "1. Title: Criterion contradicts the frozen contract",
      "   Severity: blocker",
      "   File: docs/plans/0001-add-proof/ARCHITECTURE.md",
      "   Finding: INV-1 bound exceeds the frame",
      "   Required change: Lower the INV-1 bound to the inner width",
      "2. Title: Status row repeats the old bound",
      "   Severity: major",
      "   File: not specified",
      "   Finding: not specified",
      "   Required change: not specified",
    ].join("\n"),
  )
  expect(packet).toContain("report every unamended finding, not only the first")
})

test("plan amendment packets refuse an empty escalation", () => {
  expect(() =>
    planAmendmentPacket({
      planRelPath: "docs/plans/0001-add-proof",
      round: 1,
      findings: [],
      authorizationPath: "docs/plans/0001-add-proof/AUTHORIZATION.md",
    }),
  ).toThrow("plan amendment packet requires at least one finding")
})
