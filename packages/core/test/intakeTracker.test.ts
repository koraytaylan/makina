/** Tracker failures around intake: each leaves the record sound and names no token. */
import { expect, test } from "bun:test"
import { readdir } from "node:fs/promises"
import { errorMessage } from "../src/errorMessage.ts"
import { unlessMissing } from "../src/fsPath.ts"
import { intakeStep } from "../src/intake.ts"
import { intakeDirectory, readIntakeRecord } from "../src/intakeRecord.ts"
import { githubSource } from "../src/sourceGithub.ts"
import { jiraSource } from "../src/sourceJira.ts"
import type { WorkSource } from "../src/workSource.ts"
import { parsedLines } from "./configRefusal.ts"
import { withFakeGithub } from "./fakeGithub.ts"
import { withFakeJira } from "./fakeJira.ts"
import { jsonReply, rejectionOf } from "./httpServer.ts"
import {
  admittedIssue,
  INTAKE_LIMITS,
  intakeHarness,
  intakeSource,
  LABEL,
  TOKEN,
} from "./intakeFixture.ts"
import { registerPlanningBranchFixtures } from "./planningBranchFixture.ts"
import { JIRA_LIMITS, jiraOptions } from "./sourceJiraFixture.ts"

registerPlanningBranchFixtures()

const GITHUB = { repository: "acme/widgets", token: TOKEN }

/** The source's listing with its comments and marks sent through `other`. */
function tellingThrough(listing: WorkSource, other: WorkSource): WorkSource {
  return { ...listing, comment: other.comment, mark: other.mark }
}

test.each([
  ["401", (url: string) => ({ apiUrl: url, repository: "acme/widgets", token: "wrong-token" })],
  ["404", (url: string) => ({ apiUrl: url, repository: "acme/other", token: TOKEN })],
] as const)(
  "a claim the tracker answers %s is still planned, the failure noticed",
  async (status, connection) => {
    await withFakeGithub(GITHUB, async (github) => {
      const issue = admittedIssue(github, "Add math")
      const failing = githubSource(connection(github.url), { labels: [LABEL] }, INTAKE_LIMITS)
      const harness = await intakeHarness(github, {
        source: tellingThrough(intakeSource(github), failing),
        script: [{ kind: "declined", cause: "too vague" }],
      })
      const step = await intakeStep(harness.inputs)
      expect(step.kind).toBe("blocked")
      expect(harness.notices).toEqual(
        expect.arrayContaining([
          expect.stringContaining(`could not post that it was taken on GitHub item ${issue}`),
          expect.stringContaining(status),
        ]),
      )
      expect(await readIntakeRecord(harness.root, "github", String(issue))).toMatchObject({
        state: "blocked",
      })
      expect(github.comments(issue)).toEqual([])
      const said = [...harness.notices, ...harness.logs].join("\n")
      expect(said).not.toContain(TOKEN)
      expect(said).not.toContain("wrong-token")
    })
  },
)

test("a listing the tracker refuses fails the step and writes no record", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    admittedIssue(github, "Add math")
    const harness = await intakeHarness(github, { source: intakeSource(github, "wrong-token") })
    const error = await rejectionOf(intakeStep(harness.inputs), "a refused listing")
    expect(errorMessage(error)).toContain("401")
    expect(errorMessage(error)).not.toContain("wrong-token")
    const directory = await intakeDirectory(harness.root, "github")
    expect(await unlessMissing(readdir(directory), [])).toEqual([])
  })
})

test("a malformed listing fails the step and writes no record", async () => {
  await withFakeJira(jiraOptions("cloud"), async (jira) => {
    jira.addIssue({ key: "ABC-1", summary: "Add math" })
    jira.replyWith((request) => {
      if (request.path.startsWith("/rest/api/2/search")) {
        return jsonReply({ issues: "not a list" })
      }
    })
    await withFakeGithub(GITHUB, async (github) => {
      const harness = await intakeHarness(github, {
        source: jiraSource(jira.connection, { jql: "project = ABC" }, JIRA_LIMITS),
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
        'jql = "project = ABC"',
      )
      await rejectionOf(intakeStep({ ...harness.inputs, config }), "a malformed listing")
      expect(await readIntakeRecord(harness.root, "jira", "ABC-1")).toBeUndefined()
    })
  })
})

test("intake is refused without a tracker source, and while a step already runs for the queue", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    admittedIssue(github, "Add math")
    const harness = await intakeHarness(github, { script: [{ kind: "stopped" }] })
    const { inputs } = harness
    const unsourced = intakeStep({ ...inputs, config: parsedLines('base_branch = "main"') })
    expect(errorMessage(await rejectionOf(unsourced, "no source"))).toBe(
      'refused: intake needs factory.toml [source] kind = "github", "gitlab", "azure" or "jira"',
    )
    const controller = new AbortController()
    const running = intakeStep({ ...inputs, signal: controller.signal })
    await harness.planner.started
    expect(errorMessage(await rejectionOf(intakeStep(inputs), "a second step"))).toBe(
      "refused: an intake step already runs for this GitHub queue",
    )
    controller.abort(new Error("stop"))
    await rejectionOf(running, "the stopped step")
  })
})

test("a notice the conversation cannot take is logged and never fails the step", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    admittedIssue(github, "Add math")
    const harness = await intakeHarness(github, {
      script: [{ kind: "declined", cause: "too vague" }],
    })
    const notice = (): Promise<void> => Promise.reject(new Error("session gone"))
    expect((await intakeStep({ ...harness.inputs, notice })).kind).toBe("blocked")
    expect(harness.logs).toContain("intake notice was not delivered: session gone")
  })
})
