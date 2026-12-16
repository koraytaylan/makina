/** Intake keeps a refused close for a later poll without holding up the queue. */

import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test"
import { MAX_TRACKER_RETRY_MS, TRACKER_RETRY_MS } from "../src/backoff.ts"
import { intakeStep } from "../src/intake.ts"
import { saveIntakeRecord } from "../src/intakeRecord.ts"
import { type IntakeRecord, intakeRecordIssue } from "../src/intakeRecordShape.ts"
import { ROLLUP_COMPLETE } from "../src/statusRollup.ts"
import type { WorkSource } from "../src/workSource.ts"
import { type FakeGithub, withFakeGithub } from "./fakeGithub.ts"
import {
  admittedIssue,
  approvedRecord,
  intakeHarness,
  intakeSource,
  LABEL,
  REPOSITORY,
  TOKEN,
} from "./intakeFixture.ts"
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

/** The requests the fake received, as their method and their path inside the repository. */
function requestsOf(github: FakeGithub): string[] {
  return github.requests.map(
    (request) => `${request.method} ${request.path.replace(`/repos/${REPOSITORY}`, "")}`,
  )
}

test("a refused sub-issue close leaves the item open and a new intake step skips the sub-issue already closed", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "Add math")
    const first = github.addIssue({ title: "Subtract", labels: [LABEL], parent: issue })
    const sub = github.addIssue({ title: "Add", labels: [LABEL], parent: issue })
    const real = intakeSource(github)
    const refusing: WorkSource = {
      ...real,
      mark: (item, mark, signal) => {
        if (item.key === String(sub)) {
          return Promise.reject(new Error("the tracker keeps this one open"))
        }
        return real.mark(item, mark, signal)
      },
    }
    const harness = await intakeHarness(github, { source: refusing })
    const parts = [String(first), String(sub)]
    await saveIntakeRecord(harness.root, {
      ...approvedRecord(github, issue, PLAN),
      parts,
    })
    await publishPlan(harness.root, PLAN, COMPLETED)
    await board(harness.root, COMPLETE_ROW)
    expect(await intakeStep(harness.inputs)).toMatchObject({
      kind: "in-progress",
      cause: "the tracker keeps this one open",
    })
    expect(requestsOf(github)).toEqual([`PATCH /issues/${first}`])
    expect(harness.notices).toEqual([
      `Intake: closing GitHub item ${issue} "Add math" failed: could not close its sub-item ${sub}: the tracker keeps this one open`,
    ])
    expect(await harness.record(issue)).toMatchObject({
      state: "approved",
      parts,
      closedPartCount: 1,
    })
    const restarted = {
      ...harness.inputs,
      source: intakeSource(github),
      signal: new AbortController().signal,
    }
    expect((await intakeStep(restarted)).kind).toBe("closed")
    expect(requestsOf(github)).toEqual([
      `PATCH /issues/${first}`,
      `PATCH /issues/${sub}`,
      `POST /issues/${issue}/comments`,
      `PATCH /issues/${issue}`,
    ])
    expect([sub, issue].map((number) => github.issue(number).state)).toEqual(["closed", "closed"])
    expect(github.comments(issue).at(-1)?.body).toContain("Its 2 sub-items were closed with it.")
    expect(await harness.record(issue)).toMatchObject({ state: "done", parts })
    expect((await harness.record(issue))?.closedPartCount).toBeUndefined()
  })
})

test("an acknowledged sub-issue close survives a stop before the next close and resumes from disk", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "Add math")
    const first = github.addIssue({ title: "Add", parent: issue })
    const second = github.addIssue({ title: "Subtract", parent: issue })
    const controller = new AbortController()
    const { root, inputs, record } = await intakeHarness(github, { signal: controller.signal })
    const parts = [String(first), String(second)]
    const approved = { ...approvedRecord(github, issue, PLAN), parts }
    await saveIntakeRecord(root, approved)
    await publishPlan(root, PLAN, COMPLETED)
    await board(root, COMPLETE_ROW)
    const real = intakeSource(github)
    const stopping: WorkSource = {
      ...real,
      mark: async (item, mark, signal) => {
        await real.mark(item, mark, signal)
        controller.abort(new Error("stop closing"))
      },
    }
    await expect(intakeStep({ ...inputs, source: stopping })).rejects.toThrow("stop closing")
    expect(await record(issue)).toEqual({ ...approved, closedPartCount: 1 })
    expect(requestsOf(github)).toEqual([`PATCH /issues/${first}`])
    const restarted = {
      ...inputs,
      source: intakeSource(github),
      signal: new AbortController().signal,
    }
    expect((await intakeStep(restarted)).kind).toBe("closed")
    expect(requestsOf(github)).toEqual([
      `PATCH /issues/${first}`,
      `PATCH /issues/${second}`,
      `POST /issues/${issue}/comments`,
      `PATCH /issues/${issue}`,
    ])
  })
})

test("invalid close progress cannot replace a sound record", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "Add math")
    const { root, record } = await intakeHarness(github)
    const saved = approvedRecord(github, issue, PLAN)
    await saveIntakeRecord(root, saved)
    const cases: [IntakeRecord, string][] = [
      [{ ...saved, closedPartCount: 0 }, "intake record.closedPartCount is not a whole number"],
      [
        { ...saved, parts: ["ABC-13"], closedPartCount: 2 },
        "intake record.closedPartCount disagrees with its sub-items",
      ],
      [
        { ...saved, closedPartCount: 1 },
        "intake record.closedPartCount disagrees with its sub-items",
      ],
      [
        { ...saved, parts: ["ABC-13", "ABC-14"], closedPartCount: 1, completionPosted: true },
        "intake record.closedPartCount disagrees with its sub-items or completion comment",
      ],
      [
        { ...saved, state: "done", parts: ["ABC-13"], closedPartCount: 1 },
        "intake record is done but has sub-item close progress",
      ],
    ]
    await Promise.all(
      cases.map(async ([invalid, cause]) =>
        expect(saveIntakeRecord(root, invalid)).rejects.toThrow(cause),
      ),
    )
    expect(await record(issue)).toEqual(saved)
    expect(github.requests).toEqual([])
  })
})
