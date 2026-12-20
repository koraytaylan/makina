/** A watch poll defers manual and backed-off approvals from one scan and observes planning changes. */
import { expect, setSystemTime, spyOn, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { TRACKER_RETRY_MS } from "../src/backoff.ts"
import { PLANNING_BRANCH_PREFIX } from "../src/checkpoint.ts"
import { gitOk } from "../src/git.ts"
import { BRANCH_REF_PREFIX, revParse } from "../src/gitRepository.ts"
import { intakeStep } from "../src/intake.ts"
import { saveIntakeRecord } from "../src/intakeRecord.ts"
import { approvePlanningBranch } from "../src/planningApproval.ts"
import { createPlanningBranch } from "../src/planningBranch.ts"
import { PLAN_DOCUMENT_READ_LIMIT } from "../src/planPaths.ts"
import { mapBounded } from "../src/sequential.ts"
import { withFakeGithub } from "./fakeGithub.ts"
import { admittedIssue, approvedRecord, intakeHarness, REPOSITORY, TOKEN } from "./intakeFixture.ts"
import { reviewedBatch } from "./planFixture.ts"
import {
  mathCore,
  registerPlanningBranchFixtures,
  TEST_TIMEOUT_MS,
} from "./planningBranchFixture.ts"

registerPlanningBranchFixtures()

const GITHUB = { repository: REPOSITORY, token: TOKEN }
const { planningDirectory } = await import("../src/planningRecordRead.ts")
const planningRecords = await import("../src/planningRecords.ts")
const BACKED_OFF_ITEMS = 50

test("a poll of 50 ready items in approval backoff lists the planning records once", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const { root, inputs, reader } = await intakeHarness(github)
    const baseOid = await revParse(root, "HEAD")
    const base = planningDirectory(root)
    const cause = "approval refused"
    const start = Date.now()
    const approvalRetry = { at: start + TRACKER_RETRY_MS, failures: 1, cause }
    const batchNames = Array.from({ length: BACKED_OFF_ITEMS }, (_, index) => `batch-${index}`)
    const commands = batchNames.map(
      (name) => `create ${BRANCH_REF_PREFIX}${PLANNING_BRANCH_PREFIX}${name} ${baseOid}\n`,
    )
    await gitOk(root, ["update-ref", "--stdin"], { input: commands.join("") })
    await mkdir(base, { recursive: true })
    await mapBounded(batchNames, PLAN_DOCUMENT_READ_LIMIT, async (name) => {
      const branch = `${PLANNING_BRANCH_PREFIX}${name}`
      await planningRecords.savePlanningRecord({
        root,
        directory: join(base, name),
        branch,
        baseBranch: "main",
        baseOid,
        plans: [],
      })
      const { plans: _plans, ...saved } = approvedRecord(github, admittedIssue(github, name), "")
      await saveIntakeRecord(root, { ...saved, state: "ready", branch, read: true, approvalRetry })
    })
    const listings = spyOn(planningRecords, "listPlanningRecords")
    setSystemTime(start)
    try {
      expect(await intakeStep({ ...inputs, skipInProgress: true })).toMatchObject({
        kind: "awaiting-approval",
        cause,
      })
      expect(listings).toHaveBeenCalledTimes(1)
      expect(reader.requests).toEqual([])
    } finally {
      listings.mockRestore()
      setSystemTime()
    }
  })
})

test(
  "a person's approval during another item's refusal is seen in the same poll despite backoff",
  async () => {
    await withFakeGithub(GITHUB, async (github) => {
      const { root, inputs, record, reader } = await intakeHarness(github)
      const start = Date.now()
      const delayed = start + TRACKER_RETRY_MS
      const ready = async (slug: string, at: number) => {
        const issue = admittedIssue(github, slug)
        const batch = await reviewedBatch(
          await createPlanningBranch(root, slug, "main", [{ ...mathCore, slug }]),
        )
        const { plans: _plans, ...saved } = approvedRecord(github, issue, "")
        await saveIntakeRecord(root, {
          ...saved,
          state: "ready",
          branch: batch.branch,
          read: true,
          approvalRetry: { at, failures: 1, cause: "approval refused" },
        })
        return { issue, batch }
      }
      const first = await ready("first-math", delayed)
      const due = await ready("due-math", start)
      const last = await ready("last-math", delayed)
      await gitOk(root, ["switch", "-q", "-c", "elsewhere"])
      setSystemTime(start)
      try {
        expect(
          await intakeStep({
            ...inputs,
            skipInProgress: true,
            notice: async (message) => {
              if (message.includes(` into ${due.batch.branch}. Starting it was refused:`)) {
                await gitOk(root, ["switch", "-q", "main"])
                await approvePlanningBranch(root, last.batch.branch)
              }
            },
          }),
        ).toMatchObject({
          kind: "planned",
          item: { key: String(last.issue) },
          branch: last.batch.branch,
        })
        expect((await record(first.issue))?.approvalRetry).toMatchObject({ at: delayed })
        expect((await record(due.issue))?.approvalRetry?.failures).toBe(2)
        expect(await record(last.issue)).toMatchObject({ state: "approved" })
        expect(reader.requests).toEqual([])
      } finally {
        setSystemTime()
      }
    })
  },
  TEST_TIMEOUT_MS,
)

test(
  "a manual wait lets the watch record a later approval and resume a reading, but take nothing new",
  async () => {
    await withFakeGithub(GITHUB, async (github) => {
      const first = admittedIssue(github, "First")
      const second = admittedIssue(github, "Second")
      const interrupted = admittedIssue(github, "Interrupted")
      const fresh = admittedIssue(github, "Fresh")
      const { inputs, root, record, notices } = await intakeHarness(github, {
        approve: "manual",
        script: [
          { kind: "ready", slug: "first-math" },
          { kind: "ready", slug: "second-math" },
          { kind: "refused" },
          { kind: "ready", slug: "third-math" },
        ],
      })
      const take = (issue: number) => intakeStep({ ...inputs, only: String(issue) })
      const waiting = await take(first)
      expect(waiting.kind).toBe("awaiting-approval")
      expect((await take(second)).kind).toBe("awaiting-approval")
      await expect(take(interrupted)).rejects.toThrow("a reading is already active")
      await approvePlanningBranch(root, "plans/second-math")
      const watch = { ...inputs, skipInProgress: true }
      expect(await intakeStep(watch)).toMatchObject({
        kind: "planned",
        item: { key: String(second) },
        plans: ["0002-second-math"],
      })
      expect((await record(second))?.state).toBe("approved")
      expect((await record(interrupted))?.state).toBe("planning")
      expect(await intakeStep(watch)).toMatchObject({
        kind: "awaiting-approval",
        item: { key: String(interrupted) },
      })
      const listings = spyOn(planningRecords, "listPlanningRecords")
      const before = notices.length
      try {
        expect(await intakeStep(watch)).toEqual(waiting)
        expect(listings).toHaveBeenCalledTimes(1)
        expect(notices).toHaveLength(before)
      } finally {
        listings.mockRestore()
      }
      expect((await record(first))?.state).toBe("ready")
      expect(await record(fresh)).toBeUndefined()
    })
  },
  TEST_TIMEOUT_MS,
)
