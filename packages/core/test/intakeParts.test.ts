/** Intake of an item with sub-items: read with them, blocked whole when it cannot be, and taken again once they change. */
import { expect, test } from "bun:test"
import { intakeStep } from "../src/intake.ts"
import { RETAKEN_ON_CHANGE, TAKEN_COMMENT } from "../src/intakeComments.ts"
import { readIntakeRecord } from "../src/intakeRecord.ts"
import { MAX_OBJECTIVE_BODY_CHARACTERS, MAX_OBJECTIVE_PARTS } from "../src/intakeText.ts"
import { ROLLUP_COMPLETE } from "../src/statusRollup.ts"
import type { WorkItem, WorkSource } from "../src/workSource.ts"
import { type FakeGithub, withFakeGithub } from "./fakeGithub.ts"
import { admittedIssue, intakeHarness, LABEL, REPOSITORY, TOKEN } from "./intakeFixture.ts"
import { registerPlanningBranchFixtures, TEST_TIMEOUT_MS } from "./planningBranchFixture.ts"
import { board, publishPlan } from "./statusHarness.ts"

registerPlanningBranchFixtures()

const GITHUB = { repository: REPOSITORY, token: TOKEN }
/** A plan record that is complete. */
const COMPLETED = "---\nstatus: completed\n---\n"
/** How the cause of an item too large to quote starts. */
const TOO_LARGE = /^it and its sub-items are \d+ bytes of text, more than the /u

/** A sub-issue of `parent` that carries the source's label, which no sub-issue needs to be read. */
function labelledSubIssue(
  github: FakeGithub,
  parent: number,
  issue: { title: string; body?: string },
): number {
  return github.addIssue({ ...issue, labels: [LABEL], parent })
}

/** The cause of an item refused for open sub-issues that have sub-issues of their own. */
function nestedCause(...numbers: number[]): string {
  const named = numbers.map((number) => `#${number}`).join(", ")
  return `its open sub-issues must have no sub-issues of their own, which are not read, and these have: ${named}`
}

/** The sub-issues of the item of the first test: its two open ones and its closed one. */
interface Family {
  readonly issue: number
  readonly first: number
  readonly second: number
  readonly done: number
}

/** What each issue of `family` was told, by issue. */
function told(github: FakeGithub, family: Family): Record<keyof Family, string[]> {
  const text = (number: number) => github.comments(number).map((comment) => comment.body)
  return {
    issue: text(family.issue),
    first: text(family.first),
    second: text(family.second),
    done: text(family.done),
  }
}

/** What the first sub-issue is told it needs. */
const FIRST_NEEDS = [
  "What this sub-item needs before work starts, as read from it and from the repository:",
  "- Files it changes: `src/add.ts`.",
  "- Checks that prove it: `bun test`.",
].join("\n")

test(
  "an issue is read with its open sub-issues: each is one task and is told what it needs, and they are recorded for the close",
  async () => {
    await withFakeGithub(GITHUB, async (github) => {
      const issue = admittedIssue(github, "Add math", "Rules for every part.")
      const first = labelledSubIssue(github, issue, { title: "Add", body: "Add integers." })
      const done = labelledSubIssue(github, issue, { title: "Done", body: "Old." })
      github.closeIssue(done)
      const second = labelledSubIssue(github, issue, { title: "Subtract", body: "Subtract." })
      const harness = await intakeHarness(github, {
        script: [
          {
            kind: "ready",
            slug: "math-tools",
            tasks: [
              { touches: ["src/add.ts"] },
              { touches: ["src/subtract.ts"], dependsOn: [String(first)] },
            ],
          },
        ],
      })
      expect((await intakeStep(harness.inputs)).kind).toBe("planned")
      const [request] = harness.reader.requests
      expect(request?.item).toMatchObject({
        key: String(issue),
        body: "Rules for every part.",
        parts: [
          { key: String(first), title: "Add", body: "Add integers.", open: true },
          { key: String(done), title: "Done", open: false },
          { key: String(second), title: "Subtract", body: "Subtract.", open: true },
        ],
      })
      expect(await readIntakeRecord(harness.root, "github", String(issue))).toMatchObject({
        state: "approved",
        parts: [String(first), String(second)],
      })
      expect(harness.notices[0]).toContain(
        `"Add math" (${github.url}/${REPOSITORY}/issues/${issue}), with its 2 open sub-items, one of the GitHub issues`,
      )
      expect(harness.notices).toContain(
        `Intake: GitHub item ${issue} "Add math" was read into plans/math-tools as math-tools: 2 tasks.`,
      )
      const comments = told(github, { issue, first, second, done })
      expect(comments.first).toEqual([FIRST_NEEDS])
      expect(comments.second).toEqual([
        expect.stringContaining(`- It waits for these sub-items to land first: #${first}.`),
      ])
      expect(comments.done).toEqual([])
      expect(comments.issue).toEqual([
        TAKEN_COMMENT,
        expect.stringContaining("it has 2 open sub-items, each of which is one task."),
        expect.stringContaining("on branch plans/math-tools."),
      ])
      expect([first, second].map((number) => github.issue(number).state)).toEqual(["open", "open"])
      expect(await intakeStep(harness.inputs)).toMatchObject({
        kind: "in-progress",
        item: { key: String(issue) },
      })
    })
  },
  TEST_TIMEOUT_MS,
)

test(
  "an item its source refuses is blocked before any claim or reading, and taken once its sub-issue has no sub-issue of its own",
  async () => {
    await withFakeGithub(GITHUB, async (github) => {
      const issue = admittedIssue(github, "Add math")
      const sub = github.addIssue({ title: "Nested", body: "Do it.", parent: issue })
      const deeper = github.addIssue({ title: "Deeper", parent: sub })
      const harness = await intakeHarness(github, {
        script: [{ kind: "ready", slug: "math-tools" }],
      })
      const cause = nestedCause(sub)
      expect(await intakeStep(harness.inputs)).toMatchObject({ kind: "blocked", cause })
      expect(harness.reader.requests).toEqual([])
      const blocked = await readIntakeRecord(harness.root, "github", String(issue))
      expect(blocked).toMatchObject({ state: "blocked", attempts: 0, cause })
      expect(blocked?.parts).toBeUndefined()
      expect(github.comments(issue).map((comment) => comment.body)).toEqual([
        `This item could not be started: ${cause}\n\n${RETAKEN_ON_CHANGE}`,
      ])
      expect(harness.notices).toEqual([
        `Intake: GitHub item ${issue} "Add math" is blocked: ${cause}. ${RETAKEN_ON_CHANGE} /makina-implement ${issue} asks for it again.`,
      ])
      github.issue(sub).body = "Edited by whoever opened it."
      expect(await intakeStep(harness.inputs)).toEqual({ kind: "idle" })
      expect(github.comments(issue)).toHaveLength(1)
      expect(github.comments(sub)).toEqual([])
      github.issue(deeper).parent = null
      expect((await intakeStep(harness.inputs)).kind).toBe("planned")
      expect(await readIntakeRecord(harness.root, "github", String(issue))).toMatchObject({
        state: "approved",
        attempts: 1,
        parts: [String(sub)],
      })
      expect(harness.notices.some((notice) => notice.includes("with its 1 open sub-item, "))).toBe(
        true,
      )
    })
  },
  TEST_TIMEOUT_MS,
)

test(
  "a sub-issue that carries none of the source's labels is read with its item as a task, recorded for the close and closed with it",
  async () => {
    await withFakeGithub(GITHUB, async (github) => {
      const issue = admittedIssue(github, "Add math")
      const labelled = labelledSubIssue(github, issue, { title: "Add", body: "Add it." })
      const bare = github.addIssue({ title: "Subtract", body: "Subtract it.", parent: issue })
      const harness = await intakeHarness(github, {
        script: [
          {
            kind: "ready",
            slug: "math-tools",
            tasks: [{ touches: ["src/add.ts"] }, { touches: ["src/subtract.ts"] }],
          },
        ],
      })
      expect((await intakeStep(harness.inputs)).kind).toBe("planned")
      expect(harness.reader.requests[0]?.item.parts?.map((part) => part.key)).toEqual([
        String(labelled),
        String(bare),
      ])
      const record = await readIntakeRecord(harness.root, "github", String(issue))
      expect(record).toMatchObject({ parts: [String(labelled), String(bare)] })
      const [plan = ""] = record?.plans ?? []
      await publishPlan(harness.root, plan, COMPLETED)
      await board(
        harness.root,
        `| 0001 | Add | ${ROLLUP_COMPLETE} | 2/2 | ok | [status](${plan}/STATUS.md) |`,
      )
      expect((await intakeStep(harness.inputs)).kind).toBe("closed")
      expect([issue, labelled, bare].map((number) => github.issue(number).state)).toEqual([
        "closed",
        "closed",
        "closed",
      ])
    })
  },
  TEST_TIMEOUT_MS,
)

test(
  "a blocked item is taken again once one of its sub-issues changes",
  async () => {
    await withFakeGithub(GITHUB, async (github) => {
      const issue = admittedIssue(github, "Add math")
      const sub = labelledSubIssue(github, issue, { title: "Add", body: "Add it." })
      const harness = await intakeHarness(github, {
        script: [
          { kind: "declined", cause: "too vague" },
          { kind: "ready", slug: "math-tools" },
        ],
      })
      expect((await intakeStep(harness.inputs)).kind).toBe("blocked")
      expect(await readIntakeRecord(harness.root, "github", String(issue))).toMatchObject({
        state: "blocked",
        parts: [String(sub)],
      })
      expect(await intakeStep(harness.inputs)).toEqual({ kind: "idle" })
      github.issue(sub).body = "Add integer addition to src/math.ts."
      expect((await intakeStep(harness.inputs)).kind).toBe("planned")
      expect(harness.reader.requests).toHaveLength(2)
      expect(harness.reader.requests[1]?.item.parts?.[0]?.body).toBe(
        "Add integer addition to src/math.ts.",
      )
    })
  },
  TEST_TIMEOUT_MS,
)

test("an item too large to quote whole is blocked with no claim, no reading and no part of it taken", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const body = "y".repeat(MAX_OBJECTIVE_BODY_CHARACTERS)
    const parts = Array.from({ length: MAX_OBJECTIVE_PARTS }, (_unused, index) => ({
      key: String(index + 2),
      title: `Part ${index}`,
      body,
      url: `https://github.example.test/issues/${index + 2}`,
      open: true,
    }))
    const large: WorkItem = { key: "1", title: "Large", body: "", url: "https://x.test/1", parts }
    const posted: string[] = []
    const marked: string[] = []
    const source: WorkSource = {
      name: "GitHub",
      items: () => Promise.resolve([large]),
      comment: (_item, text) => {
        posted.push(text)
        return Promise.resolve(undefined)
      },
      mark: (item, mark) => {
        marked.push(`${item.key} ${mark}`)
        return Promise.resolve()
      },
    }
    const harness = await intakeHarness(github, { source })
    const step = await intakeStep(harness.inputs)
    expect(step).toMatchObject({
      kind: "blocked",
      cause: expect.stringMatching(TOO_LARGE),
    })
    expect(harness.reader.requests).toEqual([])
    expect(marked).toEqual([])
    expect(posted).toEqual([expect.stringContaining("split it into several items")])
    expect(await readIntakeRecord(harness.root, "github", "1")).toMatchObject({
      state: "blocked",
      attempts: 0,
    })
  })
})

test(
  "re-reading a blocked item clears stale parts when all sub-issues are closed",
  async () => {
    await withFakeGithub(GITHUB, async (github) => {
      const issue = admittedIssue(github, "Add math")
      const sub = labelledSubIssue(github, issue, { title: "Sub", body: "Sub work." })
      const harness = await intakeHarness(github, {
        script: [
          { kind: "declined", cause: "wait for sub" },
          { kind: "ready", slug: "math-tools" },
        ],
      })
      expect((await intakeStep(harness.inputs)).kind).toBe("blocked")
      expect((await readIntakeRecord(harness.root, "github", String(issue)))?.parts).toEqual([
        String(sub),
      ])
      github.closeIssue(sub)
      expect((await intakeStep(harness.inputs)).kind).toBe("planned")
      const saved = await readIntakeRecord(harness.root, "github", String(issue))
      expect(saved?.parts).toBeUndefined()
    })
  },
  TEST_TIMEOUT_MS,
)
