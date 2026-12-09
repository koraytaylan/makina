/**
 * An item an earlier version authored plans for: its record is ready on a branch no reading wrote.
 * That branch is never approved in code; the item is read again, and the branch is left to a person.
 */
import { expect, test } from "bun:test"
import { intakeStep } from "../src/intake.ts"
import { readIntakeRecord, saveIntakeRecord } from "../src/intakeRecord.ts"
import type { IntakeRecord } from "../src/intakeRecordShape.ts"
import { approvePlanningBranch } from "../src/planningApproval.ts"
import { listPlanningRecords } from "../src/planningRecords.ts"
import { type FakeGithub, withFakeGithub } from "./fakeGithub.ts"
import { admittedIssue, type IntakeHarness, intakeHarness, TOKEN } from "./intakeFixture.ts"
import { registerPlanningBranchFixtures, TEST_TIMEOUT_MS } from "./planningBranchFixture.ts"
import { required } from "./required.ts"

registerPlanningBranchFixtures()

const GITHUB = { repository: "acme/widgets", token: TOKEN }
/** The branch the earlier version authored its plans on. */
const AUTHORED = "plans/authored-plans"

/**
 * An item whose record is as an earlier version left it: ready on a branch of authored plans, with
 * no mark that a reading wrote it. The reader's script holds the reading a later step asks for.
 */
async function authoredItem(
  github: FakeGithub,
): Promise<{ harness: IntakeHarness; issue: number; record: IntakeRecord }> {
  const issue = admittedIssue(github, "Add math")
  const harness = await intakeHarness(github, {
    approve: "manual",
    script: [{ kind: "ready", slug: "authored-plans" }],
  })
  await intakeStep(harness.inputs)
  const saved = required(await readIntakeRecord(harness.root, "github", String(issue)), "record")
  if (saved.state !== "ready" || saved.read !== true) {
    throw new Error(`a reading must leave a ready record that says so: ${JSON.stringify(saved)}`)
  }
  const { read: _read, noticed: _noticed, ...record } = saved
  await saveIntakeRecord(harness.root, record)
  harness.script.push({ kind: "ready", slug: "read-item" })
  return { harness, issue, record }
}

/** The step's inputs under `source.approve = "automatic"`, as the settings of the item's repository say. */
async function automatic(github: FakeGithub, harness: IntakeHarness) {
  const { inputs } = await intakeHarness(github, { approve: "automatic" })
  return { ...harness.inputs, config: inputs.config }
}

test(
  "a branch of authored plans is never approved in code: the item is read again and the branch is left",
  async () => {
    await withFakeGithub(GITHUB, async (github) => {
      const { harness, issue } = await authoredItem(github)
      const step = await intakeStep(await automatic(github, harness))
      expect(step).toMatchObject({ kind: "planned", branch: "plans/read-item" })
      expect(harness.reader.requests).toHaveLength(2)
      const records = await listPlanningRecords(harness.root)
      const approved = (branch: string) =>
        records.find((record) => record.branch === branch)?.approvedOid
      expect(approved("plans/read-item")).toBeDefined()
      expect(approved(AUTHORED)).toBeUndefined()
      expect(await readIntakeRecord(harness.root, "github", String(issue))).toMatchObject({
        state: "approved",
        branch: "plans/read-item",
      })
      expect(harness.notices).toContainEqual(
        expect.stringContaining(
          `has plans authored for it on ${AUTHORED}. An item is read as it is written now, so that branch is not started and is left as it is; the item is read again.`,
        ),
      )
    })
  },
  TEST_TIMEOUT_MS,
)

test(
  "authored plans a person approved are recorded as the item's plans, and the item is not read again",
  async () => {
    await withFakeGithub(GITHUB, async (github) => {
      const { harness, issue } = await authoredItem(github)
      await approvePlanningBranch(harness.root, AUTHORED)
      const step = await intakeStep(await automatic(github, harness))
      expect(step).toMatchObject({ kind: "planned", branch: AUTHORED })
      expect(harness.reader.requests).toHaveLength(1)
      expect(await readIntakeRecord(harness.root, "github", String(issue))).toMatchObject({
        state: "approved",
        branch: AUTHORED,
      })
    })
  },
  TEST_TIMEOUT_MS,
)

test(
  "an item with authored plans that the tracker no longer lists is blocked, and nothing is approved",
  async () => {
    await withFakeGithub(GITHUB, async (github) => {
      const { harness, issue } = await authoredItem(github)
      github.closeIssue(issue)
      const step = await intakeStep(await automatic(github, harness))
      expect(step).toMatchObject({
        kind: "blocked",
        cause: `plans were authored for it on ${AUTHORED}, which is not started, and it is no longer among the open GitHub issues of acme/widgets labelled "makina"`,
      })
      expect(harness.reader.requests).toHaveLength(1)
      expect((await listPlanningRecords(harness.root))[0]?.approvedOid).toBeUndefined()
    })
  },
  TEST_TIMEOUT_MS,
)

test(
  "a record a reading made ready says so, and its branch is approved in code as before",
  async () => {
    await withFakeGithub(GITHUB, async (github) => {
      const issue = admittedIssue(github, "Add math")
      const harness = await intakeHarness(github, {
        script: [{ kind: "ready", slug: "math-tools" }],
      })
      expect((await intakeStep(harness.inputs)).kind).toBe("planned")
      expect(harness.reader.requests).toHaveLength(1)
      expect(await readIntakeRecord(harness.root, "github", String(issue))).toMatchObject({
        state: "approved",
        branch: "plans/math-tools",
      })
    })
  },
  TEST_TIMEOUT_MS,
)
