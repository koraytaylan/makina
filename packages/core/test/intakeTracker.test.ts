/** Tracker failures around intake: each leaves the record sound and names no token. */
import { expect, test } from "bun:test"
import { mkdir, readdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { errorMessage } from "../src/errorMessage.ts"
import { unlessMissing } from "../src/fsPath.ts"
import { MAX_SERVICE_PAGES } from "../src/httpClient.ts"
import { intakeStep } from "../src/intake.ts"
import { intakeDirectory, saveIntakeRecord } from "../src/intakeRecord.ts"
import { INTAKE_CURSOR } from "../src/intakeScan.ts"
import { forEachSequentially } from "../src/sequential.ts"
import { githubSource } from "../src/sourceGithub.ts"
import { jiraSource } from "../src/sourceJira.ts"
import type { WorkSource } from "../src/workSource.ts"
import { parsedLines } from "./configRefusal.ts"
import { withFakeGithub } from "./fakeGithub.ts"
import { withFakeJira } from "./fakeJira.ts"
import { jsonReply, rejectionOf } from "./httpServer.ts"
import {
  admittedIssue,
  approvedRecord,
  INTAKE_LIMITS,
  intakeHarness,
  intakeSource,
  LABEL,
  TOKEN,
} from "./intakeFixture.ts"
import { registerPlanningBranchFixtures } from "./planningBranchFixture.ts"
import { required } from "./required.ts"
import { JIRA_LIMITS, jiraOptions } from "./sourceJiraFixture.ts"

registerPlanningBranchFixtures()

const GITHUB = { repository: "acme/widgets", token: TOKEN }

test("a damaged intake cursor refuses a scan before listing or claiming work", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    admittedIssue(github, "Ready")
    const { root, inputs, reader } = await intakeHarness(github)
    const directory = await intakeDirectory(root, inputs.source.target)
    const path = join(directory, INTAKE_CURSOR)
    await mkdir(directory, { recursive: true })
    const text = JSON.stringify({ key: inputs.source.scanKey, page: -1 })
    await writeFile(path, text)
    await expect(intakeStep(inputs)).rejects.toThrow(`invalid intake cursor ${path}`)
    expect(github.requests).toEqual([])
    expect(reader.requests).toEqual([])
    expect(await Bun.file(path).text()).toBe(text)
  })
})

test("a new filter starts on the first page and fails closed when a title needs more pages", async () => {
  await withFakeGithub({ ...GITHUB, pageSize: 1 }, async (github) => {
    const parent = MAX_SERVICE_PAGES + 1
    for (let i = 0; i < MAX_SERVICE_PAGES; i += 1) {
      github.addIssue({ title: "Part", labels: [LABEL], parent })
    }
    admittedIssue(github, "Parent")
    const { inputs, reader } = await intakeHarness(github)
    expect(await intakeStep(inputs)).toEqual({ kind: "scanning", page: parent })
    const source = githubSource(
      github.connection,
      { labels: [LABEL], title: "Parent" },
      INTAKE_LIMITS,
    )
    const before = github.requests.length
    await expect(intakeStep({ ...inputs, source })).rejects.toThrow(
      `GitHub listed more than ${MAX_SERVICE_PAGES} pages`,
    )
    expect(github.requests[before]?.query.page).toBeUndefined()
    expect(reader.requests).toEqual([])
    expect(github.requests.every(({ method }) => method === "GET")).toBe(true)
  })
})

test("intake resumes beyond blocked and handled issues, checks parents on earlier pages and wraps back to edits", async () => {
  await withFakeGithub({ ...GITHUB, pageSize: 1 }, async (github) => {
    const blocked = admittedIssue(github, "Needs details")
    const handled = Array.from({ length: MAX_SERVICE_PAGES - 1 }, () =>
      admittedIssue(github, "Already handled"),
    )
    const parent = required(handled[0], "handled parent")
    const child = github.addIssue({ title: "Part", labels: [LABEL], parent })
    const fresh = admittedIssue(github, "New work")
    const { root, inputs, reader } = await intakeHarness(github, {
      script: [blocked, fresh, blocked].map(() => ({ kind: "declined", cause: "too vague" })),
    })
    await forEachSequentially(handled, (number) =>
      saveIntakeRecord(root, { ...approvedRecord(github, number, "0001-math"), state: "done" }),
    )
    expect(await intakeStep(inputs)).toMatchObject({
      kind: "blocked",
      item: { key: String(blocked) },
    })
    const listings = () => github.requests.filter(({ path }) => path.endsWith("/issues"))
    const before = listings().length
    const page = MAX_SERVICE_PAGES + 1
    expect(await intakeStep(inputs)).toEqual({ kind: "scanning", page })
    expect(listings().length - before).toBe(MAX_SERVICE_PAGES)
    expect(await intakeStep({ ...inputs, only: String(child) })).toEqual({ kind: "idle" })
    const restarted = { ...inputs, source: intakeSource(github) }
    github.issue(child).parent = fresh + 1
    await expect(intakeStep(restarted)).rejects.toThrow(`/issues/${fresh + 1} with 404`)
    expect(reader.requests).toHaveLength(1)
    github.issue(child).parent = parent
    expect(await intakeStep(restarted)).toMatchObject({
      kind: "blocked",
      item: { key: String(fresh) },
    })
    expect(listings().at(-2)?.query.page).toBe(String(page))
    expect(await intakeStep(restarted)).toEqual({ kind: "idle" })
    github.issue(blocked).title = "Updated"
    expect(await intakeStep(restarted)).toMatchObject({
      kind: "blocked",
      item: { key: String(blocked) },
    })
    expect(reader.requests.map(({ item }) => item.key)).toEqual(
      [blocked, fresh, blocked].map(String),
    )
  })
})

/** The source's listing with its comments and marks sent through `other`. */
function tellingThrough(listing: WorkSource, other: WorkSource): WorkSource {
  return { ...listing, comment: other.comment, mark: other.mark }
}

test.each([
  ["401", (url: string) => ({ apiUrl: url, repository: "acme/widgets", token: "wrong-token" })],
  ["404", (url: string) => ({ apiUrl: url, repository: "acme/other", token: TOKEN })],
] as const)(
  "a claim the tracker answers %s is still read, the failure noticed",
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
      expect(await harness.record(issue)).toMatchObject({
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
    const directory = await intakeDirectory(harness.root, harness.inputs.source.target)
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
      expect(await harness.record("ABC-1")).toBeUndefined()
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
    await harness.reader.started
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
