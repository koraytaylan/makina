import { expect, test } from "bun:test"
import { loadDashboardWork } from "../src/dashboardWork.ts"
import { intakeStep } from "../src/intake.ts"
import { saveIntakeRecord } from "../src/intakeRecord.ts"
import { intakeRecordIssue } from "../src/intakeRecordShape.ts"
import { ROLLUP_COMPLETE } from "../src/statusRollup.ts"
import { withFakeGithub } from "./fakeGithub.ts"
import {
  admittedIssue,
  approvedRecord,
  intakeHarness,
  intakeSource,
  TOKEN,
} from "./intakeFixture.ts"
import { registerPlanningBranchFixtures } from "./planningBranchFixture.ts"
import { board, publishPlan } from "./statusHarness.ts"

registerPlanningBranchFixtures()
const GITHUB = { repository: "acme/widgets", token: TOKEN }
const PLAN = "0001-add"
const COMPLETED = "---\nstatus: completed\n---\n"
const COMPLETE_ROW = `| 0001 | Add | ${ROLLUP_COMPLETE} | 1/1 | ok | [status](${PLAN}/STATUS.md) |`

test("a lost comment reply remains unconfirmed after close and never causes a duplicate", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "Add math")
    const real = intakeSource(github)
    const harness = await intakeHarness(github, {
      source: {
        ...real,
        async comment(...args) {
          await real.comment(...args)
          throw new Error("connection lost")
        },
      },
    })
    await saveIntakeRecord(harness.root, approvedRecord(github, issue, PLAN))
    await publishPlan(harness.root, PLAN, COMPLETED)
    await board(harness.root, COMPLETE_ROW)
    expect((await intakeStep(harness.inputs)).kind).toBe("in-progress")
    expect(await intakeStep(harness.inputs)).toMatchObject({
      kind: "closed",
      warning: expect.stringContaining("unconfirmed"),
    })
    expect(await harness.record(issue)).toMatchObject({
      state: "done",
      completionDelivery: "unconfirmed",
    })
    const saved = await harness.record(issue)
    const work = await loadDashboardWork(harness.root, {
      config: harness.inputs.config,
      intakeRecords: saved && [saved],
      background: true,
    })
    expect(work?.items[0]?.cause).toContain("unconfirmed")
    const original = approvedRecord(github, issue, PLAN)
    expect(intakeRecordIssue({ ...original, completionDelivery: "lost" })).toContain(
      "completionDelivery",
    )
    expect(intakeRecordIssue({ ...original, completionDelivery: "refused" })).toContain(
      "without a completion attempt",
    )
    expect(intakeRecordIssue({ ...saved, state: "planning" })).toContain("has a delivery outcome")
    expect(github.comments(issue)).toHaveLength(1)
  })
})
