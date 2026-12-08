/** An intake step scoped to one item: it takes, continues and closes that item and no other. */
import { expect, test } from "bun:test"
import { intakeStep } from "../src/intake.ts"
import { readIntakeRecord, saveIntakeRecord } from "../src/intakeRecord.ts"
import type { IntakeRecord } from "../src/intakeRecordShape.ts"
import { itemDigest } from "../src/intakeText.ts"
import { ROLLUP_COMPLETE } from "../src/statusRollup.ts"
import { withFakeGithub } from "./fakeGithub.ts"
import { admittedIssue, intakeHarness, TOKEN } from "./intakeFixture.ts"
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

test("a scoped step takes the named item, not the oldest one", () =>
  withFakeGithub(GITHUB, async (github) => {
    const first = admittedIssue(github, "First")
    const second = admittedIssue(github, "Second")
    const harness = await intakeHarness(github, {
      script: [{ kind: "ready", slug: "second-plan" }],
    })
    const step = await intakeStep({ ...harness.inputs, only: String(second) })
    expect(step).toMatchObject({ kind: "planned", item: { key: String(second) } })
    expect(await readIntakeRecord(harness.root, "github", String(first))).toBeUndefined()
  }))

test("a scoped step finds nothing to do for an item the tracker does not list", () =>
  withFakeGithub(GITHUB, async (github) => {
    admittedIssue(github, "Only")
    const harness = await intakeHarness(github)
    expect(await intakeStep({ ...harness.inputs, only: "9999" })).toEqual({ kind: "idle" })
    expect(harness.notices).toEqual([])
  }))

test("a scoped step leaves another finished item alone and waits on its own unfinished plans", () =>
  withFakeGithub(GITHUB, async (github) => {
    const mine = admittedIssue(github, "Mine")
    const other = admittedIssue(github, "Other")
    const harness = await intakeHarness(github)
    await saveIntakeRecord(harness.root, approvedRecord(other))
    await saveIntakeRecord(harness.root, { ...approvedRecord(mine), plans: ["0002-open"] })
    await publishPlan(harness.root, PLAN, COMPLETED)
    await board(harness.root, COMPLETE_ROW)
    const step = await intakeStep({ ...harness.inputs, only: String(mine) })
    expect(step).toMatchObject({ kind: "in-progress", item: { key: String(mine) } })
    expect(github.issue(other).state).toBe("open")
    expect(github.issue(mine).state).toBe("open")
  }))
