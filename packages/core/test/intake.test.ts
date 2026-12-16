/** Intake end to end over real planning branches and a loopback GitHub or Jira: take, read, approve, one item at a time. */
import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { pathPresent } from "../src/fsPath.ts"
import { revParse } from "../src/gitRepository.ts"
import { intakeStep } from "../src/intake.ts"
import { TAKEN_COMMENT } from "../src/intakeComments.ts"
import { intakeDirectory, readIntakeRecord } from "../src/intakeRecord.ts"
import { OLDEST_FIRST } from "../src/jiraSearch.ts"
import { listPlanningRecords } from "../src/planningRecords.ts"
import { jiraSource } from "../src/sourceJira.ts"
import { sourceSelection } from "../src/sourceSelection.ts"
import type { WorkSource } from "../src/workSource.ts"
import { parsedLines } from "./configRefusal.ts"
import { withFakeGithub } from "./fakeGithub.ts"
import { type FakeJira, withFakeJira } from "./fakeJira.ts"
import { jsonReply, rejectionOf } from "./httpServer.ts"
import { admittedIssue, intakeHarness, intakeSource, TOKEN } from "./intakeFixture.ts"
import { registerPlanningBranchFixtures, TEST_TIMEOUT_MS } from "./planningBranchFixture.ts"
import { JIRA_LIMITS, jiraOptions } from "./sourceJiraFixture.ts"
import { within } from "./timing.ts"

registerPlanningBranchFixtures()

const GITHUB = { repository: "acme/widgets", token: TOKEN }

test(
  "an admitted issue is claimed, read, approved in code and recorded, and told what it needs",
  async () => {
    await withFakeGithub(GITHUB, async (github) => {
      const issue = admittedIssue(github, "Add math")
      const harness = await intakeHarness(github, {
        script: [{ kind: "ready", slug: "math-tools" }],
      })
      const { root, inputs, reader } = harness
      const step = await intakeStep(inputs)
      expect(step).toMatchObject({
        kind: "planned",
        item: { key: String(issue), title: "Add math" },
        branch: "plans/math-tools",
        plans: ["0001-math-tools"],
      })
      expect(reader.requests).toHaveLength(1)
      expect(reader.requests[0]).toMatchObject({
        sessionId: "intake-session",
        source: "GitHub",
        item: { key: String(issue), title: "Add math", body: "Add it." },
      })
      expect(await harness.record(issue)).toMatchObject({
        state: "approved",
        attempts: 1,
        branch: "plans/math-tools",
        plans: ["0001-math-tools"],
      })
      const [batch] = await listPlanningRecords(root)
      expect(batch?.approvedOid).toBe(await revParse(root, "refs/heads/main"))
      const comments = github.comments(issue).map((comment) => comment.body)
      expect(comments).toEqual([
        TAKEN_COMMENT,
        expect.stringContaining("This item was read: it is one task."),
        "Work on this item starts now, as plan 0001-math-tools on branch plans/math-tools. It is closed when the plan is complete.",
      ])
      expect(comments[1]).toContain("- Files it changes: `src/math.ts`.")
      expect(comments[1]).toContain("It is recorded as plan math-tools on branch plans/math-tools.")
      expect(comments[1]).toEndWith("Work on it starts now.")
      expect(harness.notices[0]).toBe(
        `Intake: took GitHub item ${issue} "Add math" (${github.url}/acme/widgets/issues/${issue}), one of the GitHub issues of acme/widgets labelled "makina", and is reading it.`,
      )
      expect(harness.notices).toContain(
        `Intake: GitHub item ${issue} "Add math" was read into plans/math-tools as math-tools: 1 task.`,
      )
      expect(harness.notices.some((notice) => notice.includes(TOKEN))).toBe(false)
      expect(harness.logs.some((line) => line.includes(TOKEN))).toBe(false)
    })
  },
  TEST_TIMEOUT_MS,
)

test("the claim is saved before the tracker is first told", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "Add math")
    const real = intakeSource(github)
    const seen: unknown[] = []
    let root = ""
    const source: WorkSource = {
      ...real,
      comment: async (item, text, signal) => {
        seen.push((await readIntakeRecord(root, real.target, item.key))?.state)
        return await real.comment(item, text, signal)
      },
    }
    const harness = await intakeHarness(github, {
      source,
      script: [{ kind: "declined", cause: "nothing to change" }],
    })
    ;({ root } = harness)
    await intakeStep(harness.inputs)
    expect(seen[0]).toBe("planning")
    expect(github.comments(issue)).toHaveLength(2)
  })
})

test(
  "one item at a time: an approved item whose plans are unfinished keeps the next item waiting",
  async () => {
    await withFakeGithub(GITHUB, async (github) => {
      const first = admittedIssue(github, "First")
      const second = admittedIssue(github, "Second")
      const harness = await intakeHarness(github, {
        script: [{ kind: "ready", slug: "math-tools" }],
      })
      expect((await intakeStep(harness.inputs)).kind).toBe("planned")
      const waiting = await intakeStep(harness.inputs)
      expect(waiting).toMatchObject({
        kind: "in-progress",
        item: { key: String(first) },
        plans: ["0001-math-tools"],
      })
      expect(waiting).not.toHaveProperty("cause")
      expect(await harness.record(second)).toBeUndefined()
      expect(github.comments(second)).toEqual([])
      expect(harness.reader.requests).toHaveLength(1)
    })
  },
  TEST_TIMEOUT_MS,
)

test("an empty queue is idle and writes nothing", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    github.addIssue({ title: "Unlabelled", labels: ["other"] })
    const harness = await intakeHarness(github)
    expect(await intakeStep(harness.inputs)).toEqual({ kind: "idle" })
    const directory = await intakeDirectory(harness.root, harness.inputs.source.target)
    expect(await pathPresent(directory)).toBe(false)
  })
})

const JQL = 'project = ABC AND status = "To Do"'

function jiraQueue(jira: FakeJira) {
  const issue = jira.addIssue({
    key: "ABC-7",
    summary: "Add math",
    transitions: [{ id: "21", name: "Start", to: "In Progress" }],
  })
  jira.replyWith(({ query }) => {
    if (query.get("jql")?.includes(JQL) && issue.status !== "To Do") {
      return jsonReply({ issues: [], isLast: true })
    }
  })
  const config = parsedLines(
    'base_branch = "main"',
    "[jira]",
    `site = "${jira.url}"`,
    'deployment = "cloud"',
    'email_env = "INTAKE_EMAIL"',
    'token_env = "INTAKE_TOKEN"',
    "[source]",
    'kind = "jira"',
    'approve = "manual"',
    `jql = '${JQL}'`,
    'started = "Start"',
  )
  const source = jiraSource(jira.connection, { jql: JQL, started: "Start" }, JIRA_LIMITS)
  return { config, source, issue }
}

test("a declined Jira ticket is commented on and stays in the queue", async () => {
  await withFakeJira(jiraOptions("cloud"), async (jira) => {
    const { config, source, issue } = jiraQueue(jira)
    await withFakeGithub(GITHUB, async (github) => {
      const harness = await intakeHarness(github, {
        source,
        script: [{ kind: "declined", cause: "nothing to change" }],
      })
      const step = await intakeStep({ ...harness.inputs, config })
      expect(step).toMatchObject({
        kind: "blocked",
        item: { key: issue.key },
        cause: "nothing to change",
      })
      expect(issue.status).toBe("To Do")
      expect(issue.comments).toHaveLength(2)
      expect(await harness.record("ABC-7")).toMatchObject({
        state: "blocked",
      })
      const text = await readFile(
        join(await intakeDirectory(harness.root, harness.inputs.source.target), "_41_42_43-7.json"),
        "utf8",
      )
      expect(text).not.toContain(TOKEN)
    })
  })
})

test("a Jira ticket moved out of the configured JQL by someone else is not read on retry", async () => {
  await withFakeJira(jiraOptions("cloud"), async (jira) => {
    const { config, source, issue } = jiraQueue(jira)
    await withFakeGithub(GITHUB, async (github) => {
      const harness = await intakeHarness(github, { source, script: [{ kind: "refused" }] })
      const inputs = { ...harness.inputs, config }
      await rejectionOf(intakeStep(inputs), "a refused start")
      jira.setStatus(issue.key, "On Hold")
      expect(await intakeStep(inputs)).toMatchObject({
        kind: "blocked",
        cause: `its reading was interrupted and it is no longer among the open ${sourceSelection(config)}`,
      })
      expect(harness.reader.requests).toEqual([])
      expect(issue.status).toBe("On Hold")
      expect(jira.calls().filter(({ path }) => path.endsWith("/transitions"))).toEqual([])
    })
  })
})

test.each([
  ["refused", "refused: a reading is already active in this conversation", 0],
  ["stopped", "watch stopped", 1],
] as const)(
  "a %s Jira reading can retry under the same JQL and moves the ticket once after saving ready",
  async (kind, message, attempts) => {
    await withFakeJira(jiraOptions("cloud"), async (jira) => {
      const { config, source, issue } = jiraQueue(jira)
      await withFakeGithub(GITHUB, async (github) => {
        const harness = await intakeHarness(github, {
          source,
          script: [{ kind }, { kind: "ready", slug: "math-tools" }],
        })
        const marks: string[] = []
        const inputs = {
          ...harness.inputs,
          config,
          source: {
            ...source,
            mark: async (item, mark, signal) => {
              marks.push(`${mark} while ${(await harness.record(item.key))?.state}`)
              await source.mark(item, mark, signal)
            },
          } satisfies WorkSource,
        }
        const controller = new AbortController()
        const first = intakeStep({ ...inputs, signal: controller.signal })
        if (kind === "stopped") {
          await within(harness.reader.started, "the Jira reading")
          controller.abort(new Error("watch stopped"))
        }
        expect(await rejectionOf(first, kind)).toEqual(new Error(message))
        expect(await harness.record(issue.key)).toMatchObject({ state: "planning", attempts })
        expect((await intakeStep(inputs)).kind).toBe("awaiting-approval")
        expect(jira.queries.at(-1)).toBe(`(${JQL}) AND key = "${issue.key}" ${OLDEST_FIRST}`)
        expect((await intakeStep(inputs)).kind).toBe("awaiting-approval")
        expect(issue.status).toBe("In Progress")
        expect(marks).toEqual(["started while ready"])
        expect(issue.comments.filter((text) => text === TAKEN_COMMENT)).toHaveLength(1)
      })
    })
  },
  TEST_TIMEOUT_MS,
)

test("skipInProgress skips over a waiting approved item to take the next item, falling back when none remains", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const first = admittedIssue(github, "First")
    const second = admittedIssue(github, "Second")
    const harness = await intakeHarness(github, {
      script: [
        { kind: "ready", slug: "first-plan" },
        { kind: "ready", slug: "second-plan" },
      ],
    })
    expect((await intakeStep({ ...harness.inputs, skipInProgress: true })).kind).toBe("planned")
    const next = await intakeStep({ ...harness.inputs, skipInProgress: true })
    expect(next).toMatchObject({ kind: "planned", item: { key: String(second) } })
    const fallback = await intakeStep({ ...harness.inputs, skipInProgress: true })
    expect(fallback).toMatchObject({ kind: "in-progress", item: { key: String(first) } })
  })
})
