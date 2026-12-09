/**
 * Intake of an item some of whose sub-items a reading left out: the rest is worked, each left-out
 * sub-item is told why once, the close leaves it open, and an item with nothing to work is blocked.
 */
import { expect, test } from "bun:test"
import { intakeStep } from "../src/intake.ts"
import { RETAKEN_ON_CHANGE, TAKEN_COMMENT } from "../src/intakeComments.ts"
import { readIntakeRecord, saveIntakeRecord } from "../src/intakeRecord.ts"
import type { IntakeRecord } from "../src/intakeRecordShape.ts"
import { itemDigest } from "../src/intakeText.ts"
import { ROLLUP_COMPLETE } from "../src/statusRollup.ts"
import { type FakeGithub, withFakeGithub } from "./fakeGithub.ts"
import { admittedIssue, intakeHarness, LABEL, REPOSITORY, TOKEN } from "./intakeFixture.ts"
import { registerPlanningBranchFixtures, TEST_TIMEOUT_MS } from "./planningBranchFixture.ts"
import { board, publishPlan } from "./statusHarness.ts"

registerPlanningBranchFixtures()

const GITHUB = { repository: REPOSITORY, token: TOKEN }
const PLAN = "0001-add"
const COMPLETED = "---\nstatus: completed\n---\n"
const COMPLETE_ROW = `| 0001 | Add | ${ROLLUP_COMPLETE} | 1/1 | ok | [status](${PLAN}/STATUS.md) |`
const REASON = "Its own text says another sub-item replaced it."
const STAYS_OPEN =
  "It stays open: close it if it is not wanted, or rewrite it so that it can be worked."

/** An item with three open sub-issues, the second of which a reading leaves out. */
interface Family {
  readonly issue: number
  readonly first: number
  readonly second: number
  readonly third: number
}

function family(github: FakeGithub): Family {
  const issue = admittedIssue(github, "Add math", "Rules for every part.")
  const sub = (title: string) =>
    github.addIssue({ title, body: "Do it.", labels: [LABEL], parent: issue })
  return { issue, first: sub("Add"), second: sub("Subtract"), third: sub("Multiply") }
}

/** The comments an issue holds, as text. */
function told(github: FakeGithub, number: number): string[] {
  return github.comments(number).map((comment) => comment.body)
}

test(
  "a reading that leaves a sub-item out keeps the worked ones as parts and the left-out one as left, tells it why once, and names it on the item",
  async () => {
    await withFakeGithub(GITHUB, async (github) => {
      const { issue, first, second, third } = family(github)
      const left = [{ key: String(second), reason: REASON }]
      const harness = await intakeHarness(github, {
        script: [{ kind: "ready", slug: "math-tools", reading: { left } }],
      })
      expect((await intakeStep(harness.inputs)).kind).toBe("planned")
      expect(await readIntakeRecord(harness.root, "github", String(issue))).toMatchObject({
        state: "approved",
        parts: [String(first), String(third)],
        left: [String(second)],
        leftReasons: [{ key: String(second), reason: REASON, title: "Subtract" }],
      })
      expect(told(github, second)).toEqual([
        `This sub-item is left out of the work on #${issue}, which starts without it: ${REASON}\n\n${STAYS_OPEN}`,
      ])
      expect(told(github, issue)).toEqual([
        TAKEN_COMMENT,
        expect.stringContaining(
          `it has 3 open sub-items. 2 are worked, each as one task, and what each needs before work starts was added to it as a comment. 1 is left out, with the reason as a comment on it: #${second}.`,
        ),
        expect.stringContaining("on branch plans/math-tools."),
      ])
      expect(harness.notices).toContain(
        `Intake: GitHub item ${issue} "Add math" was read into plans/math-tools as math-tools: 2 tasks. Left out of the work, each with its reason as a comment on it: ${second} (${REASON}).`,
      )
      // The reading is made again over the same record: no comment of it is posted twice.
      const saved = await readIntakeRecord(harness.root, "github", String(issue))
      const { branch: _branch, plans: _plans, read: _read, ...interrupted } = saved as IntakeRecord
      await saveIntakeRecord(harness.root, { ...interrupted, state: "planning" })
      harness.script.push({ kind: "ready", slug: "math-tools-again", reading: { left } })
      expect((await intakeStep(harness.inputs)).kind).toBe("planned")
      expect(told(github, second)).toHaveLength(1)
      expect(told(github, first)).toHaveLength(1)
    })
  },
  TEST_TIMEOUT_MS,
)

test("a left-out reason and the item's comment name no person and link no issue", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const { second } = family(github)
    const reason = "Ask @octocat; #7 replaced it"
    const harness = await intakeHarness(github, {
      script: [
        { kind: "ready", slug: "math-tools", reading: { left: [{ key: String(second), reason }] } },
      ],
    })
    await intakeStep(harness.inputs)
    expect(told(github, second)[0]).toContain("Ask @​octocat; #​7 replaced it")
  })
})

test("an item with several sub-items left out says so in the plural, with each named", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const { issue, first, second, third } = family(github)
    const left = [first, third].map((number) => ({ key: String(number), reason: REASON }))
    const harness = await intakeHarness(github, {
      script: [{ kind: "ready", slug: "math-tools", reading: { left } }],
    })
    await intakeStep(harness.inputs)
    expect(told(github, issue)[1]).toContain(
      `1 is worked, each as one task, and what each needs before work starts was added to it as a comment. 2 are left out, with the reason as a comment on each: #${first}, #${third}.`,
    )
    expect(await readIntakeRecord(harness.root, "github", String(issue))).toMatchObject({
      parts: [String(second)],
      left: [String(first), String(third)],
    })
  })
})

test("a reading that leaves nothing out saves no left and words the comment as before", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const { issue } = family(github)
    const harness = await intakeHarness(github, { script: [{ kind: "ready", slug: "math-tools" }] })
    await intakeStep(harness.inputs)
    const record = await readIntakeRecord(harness.root, "github", String(issue))
    expect(record?.left).toBeUndefined()
    expect(told(github, issue)[1]).toContain(
      "it has 3 open sub-items, each of which is one task. What each needs before work starts was added to it as a comment.",
    )
  })
})

test("the close closes only the worked sub-items, leaves the left-out one open and names it in the completion comment", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const { issue, first, second, third } = family(github)
    const harness = await intakeHarness(github)
    const record: IntakeRecord = {
      source: "github",
      key: String(issue),
      url: `${github.url}/${REPOSITORY}/issues/${issue}`,
      title: "Add math",
      digest: itemDigest({ title: "Add math", body: "Add it." }),
      state: "approved",
      attempts: 1,
      branch: "plans/add",
      plans: [PLAN],
      parts: [String(first), String(third)],
      left: [String(second)],
    }
    await saveIntakeRecord(harness.root, record)
    await publishPlan(harness.root, PLAN, COMPLETED)
    await board(harness.root, COMPLETE_ROW)
    expect((await intakeStep(harness.inputs)).kind).toBe("closed")
    expect([issue, first, second, third].map((number) => github.issue(number).state)).toEqual([
      "closed",
      "closed",
      "open",
      "closed",
    ])
    expect(told(github, issue).at(-1)).toBe(
      `Every plan of this item is complete: ${PLAN}. Its 2 sub-items were closed with it. 1 sub-item was left out and stays open: #${second}.`,
    )
  })
})

test(
  "a reading that declined every sub-item tells each why once and blocks the item with the host's cause",
  async () => {
    await withFakeGithub(GITHUB, async (github) => {
      const { issue, first, second, third } = family(github)
      const left = [first, second, third].map((number) => ({
        key: String(number),
        reason: `Reason of ${number}.`,
      }))
      const harness = await intakeHarness(github, {
        script: [{ kind: "declined", cause: "the reader's own cause", left }],
      })
      const cause = "none of its 3 open sub-items can be worked; the reason is a comment on each"
      expect(await intakeStep(harness.inputs)).toMatchObject({ kind: "blocked", cause })
      for (const number of [first, second, third]) {
        expect(told(github, number)).toEqual([
          `This sub-item cannot be worked, and neither can any other open sub-item of #${issue}, so no work on #${issue} starts: Reason of ${number}.\n\n${STAYS_OPEN}`,
        ])
      }
      expect(told(github, issue).at(-1)).toBe(
        `This item could not be started: ${cause}\n\n${RETAKEN_ON_CHANGE}`,
      )
      expect(await readIntakeRecord(harness.root, "github", String(issue))).toMatchObject({
        state: "blocked",
        cause,
      })
    })
  },
  TEST_TIMEOUT_MS,
)

test(
  "an item taken again after a block posts no second taken comment and no second identical blocked comment",
  async () => {
    await withFakeGithub(GITHUB, async (github) => {
      const issue = admittedIssue(github, "Add math")
      const harness = await intakeHarness(github, {
        script: [
          { kind: "declined", cause: "too vague" },
          { kind: "declined", cause: "too vague" },
          { kind: "declined", cause: "still too vague" },
        ],
      })
      const blocked = `This item could not be started: too vague\n\n${RETAKEN_ON_CHANGE}`
      await intakeStep(harness.inputs)
      expect(told(github, issue)).toEqual([TAKEN_COMMENT, blocked])
      // A person asks for it again: it is read again, the tracker is marked started again, and
      // neither comment is posted a second time.
      expect((await intakeStep({ ...harness.inputs, only: String(issue) })).kind).toBe("blocked")
      expect(told(github, issue)).toEqual([TAKEN_COMMENT, blocked])
      expect(harness.reader.requests).toHaveLength(2)
      // A different cause is a different comment.
      await intakeStep({ ...harness.inputs, only: String(issue) })
      expect(told(github, issue)).toEqual([
        TAKEN_COMMENT,
        blocked,
        `This item could not be started: still too vague\n\n${RETAKEN_ON_CHANGE}`,
      ])
    })
  },
  TEST_TIMEOUT_MS,
)

test("an item blocked before it was taken is told it was taken once it is read", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "Add math")
    const sub = github.addIssue({ title: "Nested", body: "Do it.", parent: issue })
    const deeper = github.addIssue({ title: "Deeper", parent: sub })
    const harness = await intakeHarness(github, { script: [{ kind: "ready", slug: "math-tools" }] })
    expect((await intakeStep(harness.inputs)).kind).toBe("blocked")
    github.issue(deeper).parent = null
    expect((await intakeStep(harness.inputs)).kind).toBe("planned")
    expect(told(github, issue)[0]).toContain("could not be started")
    expect(told(github, issue)).toContain(TAKEN_COMMENT)
  })
})
