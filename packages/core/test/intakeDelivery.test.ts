import { afterEach, expect, setSystemTime, test } from "bun:test"
import { loadDashboardWork } from "../src/dashboardWork.ts"
import { MS_PER_SECOND } from "../src/httpReply.ts"
import { intakeStep } from "../src/intake.ts"
import { saveIntakeRecord } from "../src/intakeRecord.ts"
import { intakeRecordIssue } from "../src/intakeRecordShape.ts"
import { ROLLUP_COMPLETE } from "../src/statusRollup.ts"
import { withFakeGithub } from "./fakeGithub.ts"
import { jsonReply, rejectionOf, TOO_MANY_REQUESTS } from "./httpServer.ts"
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
afterEach(() => setSystemTime())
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

const SERVICE_WAIT_SECONDS = 300

test.each([
  ["comment", "GET", undefined],
  ["sub-item", "PATCH", undefined],
  ["parent", "PATCH", "acknowledged"],
] as const)(
  "a tracker deadline delays the %s close step and the item receives its completion comment once",
  async (stage, method, delivery) => {
    let refused = false
    await withFakeGithub(
      {
        ...GITHUB,
        refusal: (request) => {
          if (!refused && request.method === method) {
            refused = true
            return jsonReply({}, TOO_MANY_REQUESTS, { "retry-after": String(SERVICE_WAIT_SECONDS) })
          }
        },
      },
      async (github) => {
        const issue = admittedIssue(github, "Add math")
        const saved = approvedRecord(github, issue, PLAN)
        if (stage === "sub-item") {
          saved.parts = [String(github.addIssue({ title: "Part", parent: issue }))]
        }
        const { root, inputs, record } = await intakeHarness(github)
        await saveIntakeRecord(root, saved)
        await publishPlan(root, PLAN, COMPLETED)
        await board(root, COMPLETE_ROW)
        const start = Date.now()
        setSystemTime(start)
        if (stage === "comment") {
          await rejectionOf(inputs.source.items(inputs.signal), "rate-limited listing")
        }
        const watch = { ...inputs, retryClose: "first" as const }
        expect(await intakeStep(watch)).toMatchObject({ kind: "in-progress" })
        const retryAt = start + SERVICE_WAIT_SECONDS * MS_PER_SECOND
        const pending = await record(issue)
        expect(pending?.closeRetry?.at).toBe(retryAt)
        expect(pending?.completionDelivery).toBe(delivery)
        expect(pending?.completionPosted === true).toBe(stage === "parent")
        const sent = github.requests.length
        setSystemTime(retryAt - 1)
        expect(await intakeStep(watch)).toMatchObject({ kind: "in-progress" })
        expect(github.requests).toHaveLength(sent)
        setSystemTime(retryAt)
        expect(await intakeStep(watch)).toMatchObject({ kind: "closed" })
        expect(github.comments(issue)).toHaveLength(1)
        expect(await record(issue)).toMatchObject({
          state: "done",
          completionDelivery: "acknowledged",
        })
      },
    )
  },
)
