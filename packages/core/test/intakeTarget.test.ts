/** The tracker that owns a saved item, including where a remote selects its project. */
import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { loadDashboardWork } from "../src/dashboardWork.ts"
import { gitOk } from "../src/git.ts"
import { intakeStep } from "../src/intake.ts"
import {
  intakeDirectory,
  intakeFileName,
  readIntakeRecord,
  saveIntakeRecord,
} from "../src/intakeRecord.ts"
import { intakeStatus, planItem } from "../src/intakeStatus.ts"
import { planFollowers } from "../src/planFollowers.ts"
import { workSourceOf } from "../src/services.ts"
import { ROLLUP_COMPLETE } from "../src/statusRollup.ts"
import { trackerTarget } from "../src/workSource.ts"
import { parsedLines } from "./configRefusal.ts"
import { withEnv } from "./env.ts"
import { withFakeGithub } from "./fakeGithub.ts"
import {
  admittedIssue,
  approvedRecord,
  intakeHarness,
  REPOSITORY,
  TOKEN,
  TOKEN_VARIABLE,
} from "./intakeFixture.ts"
import { registerPlanningBranchFixtures } from "./planningBranchFixture.ts"
import { required } from "./required.ts"
import { board, publishPlan } from "./statusHarness.ts"

registerPlanningBranchFixtures()

const GITHUB = { repository: REPOSITORY, token: TOKEN }
const PLAN = "0001-add"
const COMPLETED = "---\nstatus: completed\n---\n"
const COMPLETE_ROW = `| 0001 | Add | ${ROLLUP_COMPLETE} | 1/1 | ok | [status](${PLAN}/STATUS.md) |`

test("a completed plan of another repository neither tells nor closes this repository's issue with the same number", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = github.addIssue({ title: "Unrelated", labels: [] })
    const { root, inputs } = await intakeHarness(github)
    const old = {
      ...approvedRecord(github, issue, PLAN),
      ...trackerTarget("github", github.url, "acme/old"),
      url: `${github.url}/acme/old/issues/${issue}`,
    }
    await saveIntakeRecord(root, old)
    await publishPlan(root, PLAN, COMPLETED)
    await board(root, COMPLETE_ROW)
    const followers = await planFollowers({
      ...inputs,
      slug: PLAN,
      environment: { [TOKEN_VARIABLE]: TOKEN },
    })
    await followers?.tell("A task is done.")
    const outcome = await intakeStep(inputs)
    expect(github.comments(issue)).toEqual([])
    expect(github.issue(issue).state).toBe("open")
    expect(outcome).toEqual({ kind: "idle" })
    expect(await intakeStatus(root, inputs.config)).toEqual([])
    expect(await planItem(root, inputs.source.target, PLAN)).toBeUndefined()
    expect(await readIntakeRecord(root, old, String(issue))).toEqual(old)
  })
})

test("an unbound legacy record requires reconciliation even if its web link matches", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "Unrelated")
    const { root, inputs, logs } = await intakeHarness(github)
    const { tracker, ...legacy } = approvedRecord(github, issue, PLAN)
    const parent = dirname(await intakeDirectory(root, inputs.source.target))
    await mkdir(parent, { recursive: true })
    const file = join(parent, intakeFileName(legacy.key))
    const text = JSON.stringify(legacy)
    await writeFile(file, text)
    const refusal = `intake record ${file} has no verified tracker`
    await expect(intakeStep(inputs)).rejects.toThrow(refusal)
    await expect(intakeStep({ ...inputs, only: String(issue) })).rejects.toThrow(refusal)
    expect(
      await planFollowers({ ...inputs, slug: PLAN, environment: { [TOKEN_VARIABLE]: TOKEN } }),
    ).toBeUndefined()
    expect(logs[0]).toContain(refusal)
    expect(logs[0]).toContain(tracker)
    expect(github.requests).toEqual([])
    expect(await Bun.file(file).text()).toBe(text)
  })
})

test("scoped intake reads only its own record and refuses it if it is damaged", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "Selected")
    const unrelated = admittedIssue(github, "Unrelated")
    const { root, inputs } = await intakeHarness(github)
    const directory = await intakeDirectory(root, inputs.source.target)
    await saveIntakeRecord(root, approvedRecord(github, issue, PLAN))
    const damage = "{"
    const otherFile = join(directory, intakeFileName(String(unrelated)))
    await writeFile(otherFile, damage)

    const scoped = { ...inputs, only: String(issue) }
    expect(await intakeStep(scoped)).toMatchObject({
      kind: "in-progress",
      item: { key: String(issue) },
    })
    await expect(intakeStep(inputs)).rejects.toThrow(`invalid intake record ${otherFile}`)

    const ownFile = join(directory, intakeFileName(String(issue)))
    await writeFile(ownFile, damage)
    await expect(intakeStep(scoped)).rejects.toThrow(`invalid intake record ${ownFile}`)
    expect(await Bun.file(ownFile).text()).toBe(damage)
    expect(await Bun.file(otherFile).text()).toBe(damage)
    expect(github.requests).toEqual([])
  })
})

test("a changed origin invalidates both the dashboard look and the records attached to it", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "First project")
    const { root } = await intakeHarness(github)
    const config = parsedLines(
      "[github]",
      `token_env = "${TOKEN_VARIABLE}"`,
      `api_url = "${github.url}"`,
      "[source]",
      'kind = "github"',
      'approve = "automatic"',
    )
    const host = new URL(github.url).hostname
    await gitOk(root, ["remote", "add", "origin", `git@${host}:${REPOSITORY}.git`])
    const record = approvedRecord(github, issue, PLAN)
    await saveIntakeRecord(root, record)
    const look = () =>
      withEnv({ [TOKEN_VARIABLE]: TOKEN }, () => loadDashboardWork(root, { config, now: 1 }))
    expect((await look())?.items).toMatchObject([{ state: "approved", title: "First project" }])
    await gitOk(root, ["remote", "set-url", "origin", `git@${host}:acme/other.git`])
    const changed = await look()
    expect(changed?.items).toEqual([])
    expect(changed?.error).toContain("404")
    await gitOk(root, ["remote", "remove", "origin"])
    const missing = await look()
    expect(missing?.items).toEqual([])
    expect(missing?.error).toContain("origin")
    expect(await readIntakeRecord(root, record, record.key)).toEqual(record)
  })
})

test.each([
  ["gitlab", 'project = "a/old"', 'project = "a/new"'],
  [
    "azure",
    'api_url = "https://example.test/one"\nproject = "Web"',
    'api_url = "https://example.test/two"\nproject = "Web"',
  ],
  [
    "azure",
    'api_url = "https://example.test/one"\nproject = "Web"',
    'api_url = "https://example.test/one"\nproject = "App"',
  ],
  [
    "jira",
    'site = "https://example.test/one"\ndeployment = "datacenter"',
    'site = "https://example.test/two"\ndeployment = "datacenter"',
  ],
] as const)(
  "%s distinguishes different projects or service paths under one host",
  async (kind, first, second) => {
    const tracker = async (address: string) => {
      const query: string[] = []
      if (kind === "jira") {
        query.push('jql = "project = ABC"')
      }
      const config = parsedLines(
        `[${kind}]`,
        `token_env = "${TOKEN_VARIABLE}"`,
        address,
        "[source]",
        `kind = "${kind}"`,
        'approve = "manual"',
        ...query,
      )
      const source = required(
        await workSourceOf({ root: ".", config, environment: { [TOKEN_VARIABLE]: TOKEN } }),
        "a tracker",
      )
      return source.target
    }
    expect(await tracker(first)).not.toEqual(await tracker(second))
  },
)
