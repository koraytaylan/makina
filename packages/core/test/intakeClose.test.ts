/** Intake's close of an item whose plans are complete, its retry after a tracker failure, and the read-only views. */
import { expect, test } from "bun:test"
import { intakeStep } from "../src/intake.ts"
import { readIntakeRecord, saveIntakeRecord } from "../src/intakeRecord.ts"
import type { IntakeRecord } from "../src/intakeRecordShape.ts"
import { intakeStatus, itemReference } from "../src/intakeStatus.ts"
import { itemDigest } from "../src/intakeText.ts"
import { ROLLUP_COMPLETE } from "../src/statusRollup.ts"
import { parsedLines } from "./configRefusal.ts"
import { withFakeGithub } from "./fakeGithub.ts"
import { admittedIssue, intakeHarness, intakeSource, TOKEN } from "./intakeFixture.ts"
import { registerPlanningBranchFixtures } from "./planningBranchFixture.ts"
import { board, publishPlan } from "./statusHarness.ts"

registerPlanningBranchFixtures()

const GITHUB = { repository: "acme/widgets", token: TOKEN }
const PLAN = "0001-add"
const COMPLETED = "---\nstatus: completed\n---\n"
const COMPLETE_ROW = `| 0001 | Add | ${ROLLUP_COMPLETE} | 1/1 | ok | [status](${PLAN}/STATUS.md) |`

/** The record of an approved item `issue` whose batch published PLAN. */
function approvedRecord(issue: number): IntakeRecord {
  return {
    source: "github",
    key: String(issue),
    url: `http://127.0.0.1/acme/widgets/issues/${issue}`,
    title: "Add math",
    digest: itemDigest({ title: "Add math", body: "Add it." }),
    state: "approved",
    attempts: 1,
    branch: "plans/add",
    plans: [PLAN],
  }
}

test("an approved item whose plans are complete in both records is commented, closed and saved done", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "Add math")
    admittedIssue(github, "Next")
    const harness = await intakeHarness(github)
    await saveIntakeRecord(harness.root, approvedRecord(issue))
    await publishPlan(harness.root, PLAN, COMPLETED)
    await board(harness.root, COMPLETE_ROW)
    expect(await intakeStep(harness.inputs)).toMatchObject({
      kind: "closed",
      item: { key: String(issue) },
      plans: [PLAN],
    })
    expect(github.issue(issue).state).toBe("closed")
    expect(github.comments(issue).at(-1)?.body).toContain(
      `completed every plan of this item: ${PLAN}`,
    )
    expect(await readIntakeRecord(harness.root, "github", String(issue))).toMatchObject({
      state: "done",
    })
  })
})

test("a plan complete in only one record keeps the item in progress and the queue waiting", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "Add math")
    const next = admittedIssue(github, "Next")
    const harness = await intakeHarness(github)
    await saveIntakeRecord(harness.root, approvedRecord(issue))
    await publishPlan(harness.root, PLAN, COMPLETED)
    expect(await intakeStep(harness.inputs)).toEqual({
      kind: "in-progress",
      item: { key: String(issue), title: "Add math", body: "", url: approvedRecord(issue).url },
      plans: [PLAN],
    })
    expect(github.issue(issue).state).toBe("open")
    expect(github.comments(next)).toEqual([])
  })
})

test("a close the tracker refused leaves the item approved, is noticed once and is retried", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "Add math")
    const harness = await intakeHarness(github, { source: intakeSource(github, "wrong-token") })
    await saveIntakeRecord(harness.root, approvedRecord(issue))
    await publishPlan(harness.root, PLAN, COMPLETED)
    await board(harness.root, COMPLETE_ROW)
    const failed = await intakeStep(harness.inputs)
    expect(failed).toMatchObject({ kind: "in-progress", cause: expect.stringContaining("401") })
    expect(await intakeStep(harness.inputs)).toEqual(failed)
    expect(harness.notices.filter((notice) => notice.includes("closing"))).toHaveLength(1)
    expect(await readIntakeRecord(harness.root, "github", String(issue))).toMatchObject({
      state: "approved",
    })
    expect(github.issue(issue).state).toBe("open")
    const retried = await intakeStep({ ...harness.inputs, source: intakeSource(github) })
    expect(retried.kind).toBe("closed")
    expect(github.issue(issue).state).toBe("closed")
    expect(harness.notices.some((notice) => notice.includes(TOKEN))).toBe(false)
  })
})

test("the status lists every taken item, and a plan names the item it came from", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "Add math")
    const harness = await intakeHarness(github)
    await saveIntakeRecord(harness.root, approvedRecord(issue))
    const { root, inputs } = harness
    expect(await intakeStatus(root, inputs.config)).toEqual([
      {
        source: "github",
        key: String(issue),
        url: approvedRecord(issue).url,
        title: "Add math",
        state: "approved",
        branch: "plans/add",
        plans: [PLAN],
      },
    ])
    expect(await itemReference(root, inputs.config, inputs.source, PLAN)).toBe(
      `Closes acme/widgets#${issue}`,
    )
    expect(await itemReference(root, inputs.config, inputs.source, "0002-other")).toBeUndefined()
    expect(github.requests).toEqual([])
  })
})

test("without a tracker source the views list nothing and name no item", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "Add math")
    const harness = await intakeHarness(github)
    await saveIntakeRecord(harness.root, approvedRecord(issue))
    const config = parsedLines('base_branch = "main"')
    const { root, inputs } = harness
    expect(await intakeStatus(root, config)).toEqual([])
    expect(await itemReference(root, config, inputs.source, PLAN)).toBeUndefined()
  })
})
