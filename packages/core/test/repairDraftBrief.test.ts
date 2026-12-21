import { expect, test } from "bun:test"
import type { PlanningRecord } from "../src/planningTypes.ts"
import { draftRepairPacket } from "../src/promptsRepair.ts"
import { roleContract } from "../src/repairRoles.ts"

const record = {
  branch: "plans/do-sqlite-storage",
  directory: "/state/planning/do-sqlite-storage",
  baseBranch: "develop",
  baseOid: "abc123",
  root: "/repo",
  plans: [
    { slug: "0020-seam", objective: "Introduce the storage seam", dependsOn: [] },
    { slug: "0021-directory", objective: "Move the directory", dependsOn: ["0020-seam"] },
  ],
} as unknown as PlanningRecord

test("a planning batch repair brief completes the batch's authoring against its agreed plans", () => {
  const brief = draftRepairPacket({ record, toolCalling: "direct" })
  expect(brief).toContain("UNAPPROVED planning batch")
  expect(brief).toContain("Introduce the storage seam")
  expect(brief).toContain('"dependsOn": [\n      "0020-seam"\n    ]')
  expect(brief).toContain("Do not add or remove plans")
  expect(brief).not.toContain("stopped run")
})

test("a planning batch repair brief names the findings that stopped authoring, and only then", () => {
  const plain = draftRepairPacket({ record, toolCalling: "direct" })
  expect(plain).not.toContain("What stopped authoring")
  const stopped = draftRepairPacket({
    record: { ...record, unresolved: "0020-seam: add region_tests.rs to a quarantine group" },
    toolCalling: "direct",
  })
  expect(stopped).toContain("# What stopped authoring")
  expect(stopped).toContain("0020-seam: add region_tests.rs to a quarantine group")
  expect(stopped).toContain("A plan that validates but still holds one of them is not repaired")
})

test("a planning batch repair's role contracts verify approvability, not a stopped run's refusal", () => {
  expect(roleContract("reviewer", true)).toContain("Independent read-only planning batch review")
  expect(roleContract("architect", true)).toContain("planning batch repair worker")
  expect(roleContract("reviewer", true)).not.toContain("original refusal")
  expect(roleContract("reviewer")).toContain("original refusal")
})
