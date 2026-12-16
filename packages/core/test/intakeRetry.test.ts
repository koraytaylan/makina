/** Intake keeps a refused close for a later poll without holding up the queue. */

import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test"
import { MAX_TRACKER_RETRY_MS, TRACKER_RETRY_MS } from "../src/backoff.ts"
import { intakeStep } from "../src/intake.ts"
import { saveIntakeRecord } from "../src/intakeRecord.ts"
import { intakeRecordIssue } from "../src/intakeRecordShape.ts"
import { ROLLUP_COMPLETE } from "../src/statusRollup.ts"
import { withFakeGithub } from "./fakeGithub.ts"
import { admittedIssue, approvedRecord, intakeHarness, REPOSITORY, TOKEN } from "./intakeFixture.ts"
import { registerPlanningBranchFixtures } from "./planningBranchFixture.ts"
import { board, publishPlan } from "./statusHarness.ts"

registerPlanningBranchFixtures()
afterEach(() => setSystemTime())

const GITHUB = { repository: REPOSITORY, token: TOKEN }
const PLAN = "0001-add"
const COMPLETED = "---\nstatus: completed\n---\n"
const COMPLETE_ROW = `| 0001 | Add | ${ROLLUP_COMPLETE} | 1/1 | ok | [status](${PLAN}/STATUS.md) |`

test("a refused close yields to another finished item and new work even after its retry comes due", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const refused = admittedIssue(github, "Add math")
    const other = admittedIssue(github, "Other")
    const fresh = admittedIssue(github, "Fresh")
    const { root, inputs, record, reader } = await intakeHarness(github, {
      script: [{ kind: "declined", cause: "Already done." }],
    })
    await saveIntakeRecord(root, approvedRecord(github, refused, PLAN))
    await saveIntakeRecord(root, approvedRecord(github, other, PLAN))
    await publishPlan(root, PLAN, COMPLETED)
    await board(root, COMPLETE_ROW)
    const cause = "the workflow offers no transition"
    const mark = spyOn(inputs.source, "mark").mockRejectedValueOnce(new Error(cause))
    const watch = { ...inputs, skipInProgress: true }
    const start = Date.now()
    setSystemTime(start)
    expect(await intakeStep(watch)).toMatchObject({ kind: "in-progress", cause })
    const retryAt = start + TRACKER_RETRY_MS
    expect(await record(refused)).toMatchObject({
      state: "approved",
      closeRetry: { at: retryAt, failures: 1, cause: expect.stringContaining(cause) },
    })
    expect(await intakeStep(watch)).toMatchObject({ kind: "closed", item: { key: String(other) } })
    setSystemTime(retryAt)
    expect(await intakeStep(watch)).toMatchObject({ kind: "blocked", item: { key: String(fresh) } })
    expect(reader.requests.map(({ item }) => item.key)).toEqual([String(fresh)])
    expect(github.issue(refused).state).toBe("open")
    mark.mockRejectedValueOnce(new Error(cause))
    expect(await intakeStep(watch)).toMatchObject({ kind: "in-progress", cause })
    const next = retryAt + 2 * TRACKER_RETRY_MS
    expect((await record(refused))?.closeRetry).toMatchObject({ at: next, failures: 2 })
    setSystemTime(next - 1)
    expect(await intakeStep(watch)).toMatchObject({
      kind: "in-progress",
      cause: expect.stringContaining(cause),
    })
    expect(github.issue(refused).state).toBe("open")
    setSystemTime(next)
    expect(await intakeStep(watch)).toMatchObject({
      kind: "closed",
      item: { key: String(refused) },
    })
    expect((await record(refused))?.closeRetry).toBeUndefined()
    expect(github.comments(refused)).toHaveLength(1)
  })
})

test("the oldest due close goes first, its delay is capped, and naming the item retries immediately", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const first = admittedIssue(github, "First")
    const second = admittedIssue(github, "Second")
    const { root, inputs, record } = await intakeHarness(github)
    const start = Date.now()
    setSystemTime(start)
    const failures = 20
    const closeRetry = { at: start, cause: "denied", failures }
    await saveIntakeRecord(root, { ...approvedRecord(github, first, PLAN), closeRetry })
    await saveIntakeRecord(root, {
      ...approvedRecord(github, second, PLAN),
      closeRetry: { ...closeRetry, at: start - 1 },
    })
    await publishPlan(root, PLAN, COMPLETED)
    await board(root, COMPLETE_ROW)
    spyOn(inputs.source, "mark").mockRejectedValueOnce(new Error("denied"))
    const watch = { ...inputs, skipInProgress: true }
    expect(await intakeStep(watch)).toMatchObject({
      kind: "in-progress",
      item: { key: String(second) },
    })
    expect((await record(second))?.closeRetry?.at).toBe(start + MAX_TRACKER_RETRY_MS)
    expect(await intakeStep(watch)).toMatchObject({ kind: "closed", item: { key: String(first) } })
    expect(await intakeStep({ ...inputs, only: String(second) })).toMatchObject({
      kind: "closed",
      item: { key: String(second) },
    })
    expect(github.comments(second)).toHaveLength(1)
  })
})

test("a stop during a sub-item close records no failure and takes no other work", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "Add math")
    const sub = github.addIssue({ title: "Add", parent: issue })
    admittedIssue(github, "Fresh")
    const controller = new AbortController()
    const { root, inputs, record, reader } = await intakeHarness(github, {
      signal: controller.signal,
    })
    const saved = { ...approvedRecord(github, issue, PLAN), parts: [String(sub)] }
    await saveIntakeRecord(root, saved)
    await publishPlan(root, PLAN, COMPLETED)
    await board(root, COMPLETE_ROW)
    spyOn(inputs.source, "mark").mockImplementationOnce(() => {
      controller.abort(new Error("stop closing"))
      return Promise.reject(new Error("request aborted"))
    })
    await expect(intakeStep({ ...inputs, skipInProgress: true })).rejects.toThrow("stop closing")
    expect(await record(issue)).toEqual(saved)
    expect(reader.requests).toEqual([])
    expect(github.requests).toEqual([])
  })
})

test("an invalid retry or a retry on a closed item cannot replace a sound record", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "Add math")
    const { root, record } = await intakeHarness(github)
    const saved = approvedRecord(github, issue, PLAN)
    await saveIntakeRecord(root, saved)
    const retry = { at: 1, failures: 1, cause: "denied" }
    for (const invalid of [
      { at: -1 },
      { at: Number.MAX_SAFE_INTEGER },
      { failures: 0 },
      { cause: "" },
      { extra: 1 },
    ]) {
      expect(intakeRecordIssue({ ...saved, closeRetry: { ...retry, ...invalid } })).toStartWith(
        "intake record.closeRetry is not",
      )
    }
    await expect(
      saveIntakeRecord(root, { ...saved, state: "done", closeRetry: retry }),
    ).rejects.toThrow("intake record is done but has a close retry")
    expect(await record(issue)).toEqual(saved)
  })
})
