/** Intake's close of an item whose plans are complete, its retry after a tracker failure, and the read-only views. */

import { expect, spyOn, test } from "bun:test"
import { intakeStep } from "../src/intake.ts"
import { saveIntakeRecord } from "../src/intakeRecord.ts"
import { intakeStatus, planItem } from "../src/intakeStatus.ts"
import { rollupPath } from "../src/planPaths.ts"
import { ROLLUP_COMPLETE } from "../src/statusRollup.ts"
import type { WorkSource } from "../src/workSource.ts"
import { parsedLines } from "./configRefusal.ts"
import { type FakeGithub, withFakeGithub } from "./fakeGithub.ts"
import {
  admittedIssue,
  approvedRecord,
  intakeHarness,
  intakeSource,
  LABEL,
  TOKEN,
} from "./intakeFixture.ts"
import { registerPlanningBranchFixtures } from "./planningBranchFixture.ts"
import { board, publishPlan } from "./statusHarness.ts"

registerPlanningBranchFixtures()

const GITHUB = { repository: "acme/widgets", token: TOKEN }
/** The path of the fake GitHub's issues, as a refused request names it. */
const ISSUES = `/repos/${GITHUB.repository}/issues`
const PLAN = "0001-add"
const COMPLETED = "---\nstatus: completed\n---\n"
const COMPLETE_ROW = `| 0001 | Add | ${ROLLUP_COMPLETE} | 1/1 | ok | [status](${PLAN}/STATUS.md) |`

test("a plan complete in only one record keeps the item in progress and the queue waiting", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "Add math")
    const next = admittedIssue(github, "Next")
    const harness = await intakeHarness(github)
    await saveIntakeRecord(harness.root, approvedRecord(github, issue, PLAN))
    await publishPlan(harness.root, PLAN, COMPLETED)
    expect(await intakeStep(harness.inputs)).toEqual({
      kind: "in-progress",
      item: {
        key: String(issue),
        title: "Add math",
        body: "",
        url: approvedRecord(github, issue, PLAN).url,
      },
      plans: [PLAN],
    })
    expect(github.issue(issue).state).toBe("open")
    expect(github.comments(next)).toEqual([])
  })
})

test("approved items share one roll-up read per step and close in record order when every plan agrees", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const waiting = admittedIssue(github, "Waiting")
    const next = admittedIssue(github, "Next")
    const later = admittedIssue(github, "Later")
    const { root, inputs, record } = await intakeHarness(github)
    const other = "0002-other"
    await saveIntakeRecord(root, {
      ...approvedRecord(github, waiting, PLAN),
      plans: [PLAN, other],
    })
    await saveIntakeRecord(root, approvedRecord(github, next, PLAN))
    await saveIntakeRecord(root, approvedRecord(github, later, PLAN))
    await publishPlan(root, PLAN, COMPLETED)
    await publishPlan(root, other, COMPLETED)
    await board(root, COMPLETE_ROW)
    const read = spyOn(await import("../src/status.ts"), "readRecordText")
    try {
      expect(await intakeStep(inputs)).toMatchObject({
        kind: "closed",
        item: { key: String(next) },
        plans: [PLAN],
      })
      expect(read.mock.calls.filter(([path]) => path === rollupPath(root))).toHaveLength(1)
      expect(github.issue(next).state).toBe("closed")
      expect(github.comments(next).at(-1)?.body).toContain(
        `Every plan of this item is complete: ${PLAN}.`,
      )
      expect(await record(next)).toMatchObject({ state: "done" })
      expect(github.issue(waiting).state).toBe("open")
      expect(github.issue(later).state).toBe("open")
      await board(
        root,
        `${COMPLETE_ROW}\n| 0002 | Other | ${ROLLUP_COMPLETE} | 1/1 | ok | [status](${other}/STATUS.md) |`,
      )
      expect(await intakeStep(inputs)).toMatchObject({
        kind: "closed",
        item: { key: String(waiting) },
      })
      expect(read.mock.calls.filter(([path]) => path === rollupPath(root))).toHaveLength(2)
      expect(github.issue(later).state).toBe("open")
    } finally {
      read.mockRestore()
    }
  })
})

test("a close the tracker refused leaves the item approved, says each refusal once and is retried without the comment it refused", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "Add math")
    const harness = await intakeHarness(github, { source: intakeSource(github, "wrong-token") })
    await saveIntakeRecord(harness.root, approvedRecord(github, issue, PLAN))
    await publishPlan(harness.root, PLAN, COMPLETED)
    await board(harness.root, COMPLETE_ROW)
    const failed = await intakeStep(harness.inputs)
    expect(failed).toMatchObject({ kind: "in-progress", cause: expect.stringContaining("401") })
    expect(await intakeStep(harness.inputs)).toEqual(failed)
    expect(await intakeStep(harness.inputs)).toEqual(failed)
    const closing = `Intake: closing GitHub item ${issue} "Add math" failed: could not`
    expect(harness.notices).toEqual([
      `${closing} post that its plans are complete: GitHub refused POST ${ISSUES}/${issue}/comments with 401: Requires authentication`,
      `${closing} mark it done: GitHub refused PATCH ${ISSUES}/${issue} with 401: Requires authentication`,
    ])
    expect(await harness.record(issue)).toMatchObject({
      state: "approved",
    })
    expect(github.issue(issue).state).toBe("open")
    const retried = await intakeStep({ ...harness.inputs, source: intakeSource(github) })
    expect(retried.kind).toBe("closed")
    expect(github.issue(issue).state).toBe("closed")
    expect(github.comments(issue)).toEqual([])
    expect(harness.notices.some((notice) => notice.includes(TOKEN))).toBe(false)
  })
})

/** The requests the fake received, as their method and their path inside the repository. */
function requestsOf(github: FakeGithub): string[] {
  return github.requests.map(
    (request) => `${request.method} ${request.path.replace("/repos/acme/widgets", "")}`,
  )
}

test("an item planned with sub-issues closes them first, then comments on the item and closes it", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "Add math")
    const first = github.addIssue({ title: "Add", labels: [LABEL], parent: issue })
    const second = github.addIssue({ title: "Subtract", labels: [LABEL], parent: issue })
    github.closeIssue(second)
    const harness = await intakeHarness(github)
    const parts = [String(first), String(second)]
    await saveIntakeRecord(harness.root, { ...approvedRecord(github, issue, PLAN), parts })
    await publishPlan(harness.root, PLAN, COMPLETED)
    await board(harness.root, COMPLETE_ROW)
    expect((await intakeStep(harness.inputs)).kind).toBe("closed")
    expect(requestsOf(github)).toEqual([
      `PATCH /issues/${first}`,
      `PATCH /issues/${second}`,
      `POST /issues/${issue}/comments`,
      `PATCH /issues/${issue}`,
    ])
    expect([first, second, issue].map((number) => github.issue(number).state)).toEqual([
      "closed",
      "closed",
      "closed",
    ])
    expect(github.issue(first).stateReason).toBe("completed")
    expect(github.comments(issue).at(-1)?.body).toContain(
      `Every plan of this item is complete: ${PLAN}. Its 2 sub-items were closed with it.`,
    )
    expect(github.comments(first)).toEqual([])
    expect(await harness.record(issue)).toMatchObject({
      state: "done",
      parts,
    })
  })
})

test("a sub-issue the tracker refuses to close leaves the item open and uncommented, and the close is retried", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "Add math")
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
    await saveIntakeRecord(harness.root, {
      ...approvedRecord(github, issue, PLAN),
      parts: [String(sub)],
    })
    await publishPlan(harness.root, PLAN, COMPLETED)
    await board(harness.root, COMPLETE_ROW)
    expect(await intakeStep(harness.inputs)).toMatchObject({
      kind: "in-progress",
      cause: "the tracker keeps this one open",
    })
    expect(requestsOf(github)).toEqual([])
    expect(harness.notices).toEqual([
      `Intake: closing GitHub item ${issue} "Add math" failed: could not close its sub-item ${sub}: the tracker keeps this one open`,
    ])
    expect(await harness.record(issue)).toMatchObject({
      state: "approved",
    })
    expect((await intakeStep({ ...harness.inputs, source: real })).kind).toBe("closed")
    expect([sub, issue].map((number) => github.issue(number).state)).toEqual(["closed", "closed"])
    expect(github.comments(issue).at(-1)?.body).toContain("Its 1 sub-item was closed with it.")
  })
})

test("a close whose mark the tracker refuses posts the completion comment once and says its cause once", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "Add math")
    const real = intakeSource(github)
    const refusing: WorkSource = {
      ...real,
      mark: () => Promise.reject(new Error("the workflow offers no such transition")),
    }
    const harness = await intakeHarness(github, { source: refusing })
    await saveIntakeRecord(harness.root, approvedRecord(github, issue, PLAN))
    await publishPlan(harness.root, PLAN, COMPLETED)
    await board(harness.root, COMPLETE_ROW)
    const failed = await intakeStep(harness.inputs)
    expect(failed).toMatchObject({
      kind: "in-progress",
      cause: "the workflow offers no such transition",
    })
    expect(await intakeStep(harness.inputs)).toEqual(failed)
    expect(await intakeStep(harness.inputs)).toEqual(failed)
    expect(github.comments(issue).map((comment) => comment.body)).toEqual([
      `Every plan of this item is complete: ${PLAN}.`,
    ])
    expect(harness.notices).toEqual([
      `Intake: closing GitHub item ${issue} "Add math" failed: could not mark it done: the workflow offers no such transition`,
    ])
    expect(await harness.record(issue)).toMatchObject({
      state: "approved",
      completionPosted: true,
    })
    expect((await intakeStep({ ...harness.inputs, source: real })).kind).toBe("closed")
    expect(github.comments(issue)).toHaveLength(1)
    expect(github.issue(issue).state).toBe("closed")
  })
})

test("the status lists every taken item, and a plan names the item it came from", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "Add math")
    const harness = await intakeHarness(github)
    await saveIntakeRecord(harness.root, approvedRecord(github, issue, PLAN))
    const { root, inputs } = harness
    expect(await intakeStatus(root, inputs.config)).toEqual([
      {
        source: "github",
        key: String(issue),
        url: approvedRecord(github, issue, PLAN).url,
        title: "Add math",
        state: "approved",
        branch: "plans/add",
        plans: [PLAN],
      },
    ])
    expect(await planItem(root, inputs.source.target, PLAN)).toEqual({
      source: "github",
      key: String(issue),
      url: approvedRecord(github, issue, PLAN).url,
      title: "Add math",
    })
    expect(await planItem(root, inputs.source.target, "0002-other")).toBeUndefined()
    expect(github.requests).toEqual([])
  })
})

test("without a tracker source the views list nothing and name no item", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "Add math")
    const harness = await intakeHarness(github)
    await saveIntakeRecord(harness.root, approvedRecord(github, issue, PLAN))
    const config = parsedLines('base_branch = "main"')
    const { root } = harness
    expect(await intakeStatus(root, config)).toEqual([])
    expect(await planItem(root, undefined, PLAN)).toBeUndefined()
  })
})

test("the status carries what a reading left out, with each sub-item's reason", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "Add math")
    const harness = await intakeHarness(github)
    await saveIntakeRecord(harness.root, {
      ...approvedRecord(github, issue, PLAN),
      parts: ["201"],
      left: ["202"],
      leftReasons: [{ key: "202", reason: "Superseded by 201." }],
    })
    const [entry] = await intakeStatus(harness.root, harness.inputs.config)
    expect(entry).toMatchObject({
      left: ["202"],
      leftReasons: [{ key: "202", reason: "Superseded by 201." }],
    })
  })
})
