/** A plan's followers: found from the intake records and the settings alone, and told without ever throwing. */

import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  intakeDirectory,
  intakeFileName,
  readIntakeRecord,
  saveIntakeRecord,
} from "../src/intakeRecord.ts"
import {
  MAX_UPDATE_CHARACTERS,
  planDeliveredText,
  planFollowers,
  taskLandedText,
} from "../src/planFollowers.ts"
import { trackerTarget } from "../src/workSource.ts"
import { SHA256_OID_LENGTH } from "./checkpointFixtures.ts"
import { parsedLines } from "./configRefusal.ts"
import { withFakeGithub } from "./fakeGithub.ts"
import { type FakeJira, withFakeJira } from "./fakeJira.ts"
import { remoteFixture } from "./gitRemoteFixtures.ts"
import { INTAKE_LIMITS, intakeConfig, REPOSITORY } from "./intakeFixture.ts"
import { JIRA_LIMITS, jiraOptions, TOKEN } from "./sourceJiraFixture.ts"

const SLUG = "0007-add-a-flag"
const KEY = "ABC-12"
const TOKEN_VARIABLE = "FOLLOWERS_TOKEN"
const ENVIRONMENT = { [TOKEN_VARIABLE]: TOKEN }
/** The variable the intake fixture's GitHub settings read their token from. */
const GITHUB_VARIABLE = "INTAKE_TOKEN"
const GITHUB_ENVIRONMENT = { [GITHUB_VARIABLE]: "t" }
const ZERO_WIDTH_SPACE = "​"

function settings(jira: FakeJira) {
  return parsedLines(
    "[jira]",
    `site = "${jira.url}"`,
    'deployment = "datacenter"',
    `token_env = "${TOKEN_VARIABLE}"`,
    "[source]",
    'kind = "jira"',
    'approve = "manual"',
    'jql = "project = ABC"',
  )
}

/** A repository whose intake took the item `KEY` and published the plan `SLUG` from it. */
async function takenRepository(jira: FakeJira): Promise<string> {
  const { root } = await remoteFixture()
  await saveIntakeRecord(root, {
    ...trackerTarget("jira", jira.url, "datacenter"),
    key: KEY,
    url: `${jira.url}/browse/${KEY}`,
    title: "A title anyone may have written",
    digest: "a".repeat(SHA256_OID_LENGTH),
    state: "approved",
    attempts: 1,
    branch: "plans/taken-item",
    plans: [SLUG],
  })
  return root
}

function withJira(body: (jira: FakeJira, logs: string[]) => Promise<void>) {
  return () =>
    withFakeJira(jiraOptions("datacenter"), async (jira) => {
      jira.addIssue({ key: KEY, summary: "Add a flag" })
      await body(jira, [])
    })
}

test(
  "the followers of a plan are the item it was read from, told by one comment on that item",
  withJira(async (jira, logs) => {
    const root = await takenRepository(jira)
    const inputs = { root, config: settings(jira), environment: ENVIRONMENT, limits: JIRA_LIMITS }
    const followers = await planFollowers({ ...inputs, slug: SLUG, log: (line) => logs.push(line) })
    await followers?.tell("A task is done.")
    expect(jira.issue(KEY).comments).toEqual(["A task is done."])
    expect(logs).toEqual([])
  }),
)

test(
  "a plan no item published, and a repository without a source, have no followers and ask no tracker",
  withJira(async (jira, logs) => {
    const root = await takenRepository(jira)
    const log = (line: string) => logs.push(line)
    const inputs = { root, environment: ENVIRONMENT, limits: JIRA_LIMITS, log }
    const other = await planFollowers({ ...inputs, config: settings(jira), slug: "0008-other" })
    const plans = await planFollowers({ ...inputs, config: parsedLines(), slug: SLUG })
    expect([other, plans]).toEqual([undefined, undefined])
    expect(jira.calls()).toEqual([])
    expect(logs).toEqual([])
  }),
)

test(
  "a tracker that refuses the comment, a token that is not set and a record that cannot be read are logged and never thrown",
  withJira(async (jira, logs) => {
    const root = await takenRepository(jira)
    const log = (line: string) => logs.push(line)
    const inputs = { root, config: settings(jira), limits: JIRA_LIMITS, slug: SLUG, log }
    const refused = await planFollowers({ ...inputs, environment: { [TOKEN_VARIABLE]: "wrong" } })
    await refused?.tell("A task is done.")
    expect(await planFollowers({ ...inputs, environment: {} })).toBeUndefined()
    const directory = await intakeDirectory(root, trackerTarget("jira", jira.url, "datacenter"))
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, intakeFileName("ABC-13")), "{ not a record")
    expect(await planFollowers({ ...inputs, environment: ENVIRONMENT })).toBeUndefined()
    expect(jira.issue(KEY).comments).toEqual([])
    const [refusal, ...unreadable] = logs
    expect(refusal).toStartWith(
      `plan ${SLUG}: Jira item ${KEY} was not told of its progress: Jira refused POST /rest/api/2/issue/${KEY}/comment with 401`,
    )
    const cannot = `plan ${SLUG}: its tracker item cannot be told of its progress: `
    expect(unreadable.map((line) => line.slice(0, cannot.length))).toEqual([cannot, cannot])
    expect(logs.join("\n")).not.toContain(TOKEN)
  }),
)

test("a landed task is told with how far its plan is, its title, the host's proof and the implementer's note", () => {
  const landed = { slug: SLUG, title: "Add the --dry-run flag", done: 3, total: 7 }
  expect(taskLandedText("/repo", landed)).toBe(
    `A task of plan ${SLUG} is done (3 of 7): Add the --dry-run flag\n\nIt passed its checks and an independent review.`,
  )
  expect(
    taskLandedText("/repo", { ...landed, update: "The command can now show what it would do." }),
  ).toBe(
    `A task of plan ${SLUG} is done (3 of 7): Add the --dry-run flag\n\nIt passed its checks and an independent review. Its implementer's note: The command can now show what it would do.`,
  )
})

test("a role's words are posted without a local path, a URL credential or a name the tracker would notify", () => {
  const update =
    "Ask @all or [~admin] and mail a@b.example; see /repo/src/a.ts, /Users/someone/.ssh/key and https://user:secret@host.example/x"
  const text = taskLandedText("/repo", {
    slug: SLUG,
    title: "Thank @octocat",
    done: 1,
    total: 1,
    update,
  })
  expect(text).toContain(`: Thank @${ZERO_WIDTH_SPACE}octocat\n\n`)
  expect(text).toEndWith(
    `Its implementer's note: Ask @${ZERO_WIDTH_SPACE}all or [${ZERO_WIDTH_SPACE}~admin] and mail a@${ZERO_WIDTH_SPACE}b.example; see src/a.ts, <local path> and https://***@${ZERO_WIDTH_SPACE}host.example/x`,
  )
  const long = taskLandedText("/repo", {
    slug: SLUG,
    title: "t".repeat(MAX_UPDATE_CHARACTERS),
    done: 1,
    total: 1,
  })
  expect(long.split("\n")[0]?.length).toBeLessThan(MAX_UPDATE_CHARACTERS)
})

test("a landed task's title is posted as every text on a tracker is: no local path, the repository's own made relative, and no linked issue", () => {
  const landed = { slug: SLUG, done: 1, total: 2 }
  const lead = `A task of plan ${SLUG} is done (1 of 2): `
  const loaded = "Load /Users/ana/.config/app.toml into /repo/src/config.ts"
  expect(taskLandedText("/repo", { ...landed, title: loaded })).toStartWith(
    `${lead}Load <local path> into src/config.ts\n\n`,
  )
  // A route reads as a local path does: the cost of showing a tracker no path of the machine.
  expect(taskLandedText("/repo", { ...landed, title: "Serve GET /api/v1/widgets" })).toStartWith(
    `${lead}Serve GET <local path>\n\n`,
  )
  expect(taskLandedText("/repo", { ...landed, title: "Fix #12 for @ana" })).toStartWith(
    `${lead}Fix #${ZERO_WIDTH_SPACE}12 for @${ZERO_WIDTH_SPACE}ana\n\n`,
  )
})

test("an implementer's note links no issue or request", () => {
  const text = taskLandedText("/repo", {
    slug: SLUG,
    title: "Add a widget",
    done: 1,
    total: 1,
    update: "This also covers #12 and !7.",
  })
  expect(text).toEndWith(
    `Its implementer's note: This also covers #${ZERO_WIDTH_SPACE}12 and !${ZERO_WIDTH_SPACE}7.`,
  )
})

test("a delivered plan is told with its request's link and when it lands", () => {
  const url = "https://github.example/acme/widgets/pull/4"
  expect(planDeliveredText({ slug: SLUG, noun: "pull request", url, baseBranch: "main" })).toBe(
    `Plan ${SLUG} is delivered as the pull request ${url}. It lands on main when that request is merged.`,
  )
})

/** The record of an item `issue` of the fake GitHub, whose plan `SLUG` it published. */
function githubRecord(url: string, issue: number) {
  return {
    ...trackerTarget("github", url, REPOSITORY),
    key: String(issue),
    url: `${url}/${REPOSITORY}/issues/${issue}`,
    title: "Add a flag",
    digest: "a".repeat(SHA256_OID_LENGTH),
    state: "approved" as const,
    attempts: 1,
    branch: "plans/taken-item",
    plans: [SLUG],
  }
}

test("the id of a comment a tracker answered is kept in the item's record, for the next reading to know it as makina's", async () => {
  await withFakeGithub({ repository: REPOSITORY, token: "t" }, async (github) => {
    const issue = github.addIssue({ title: "Add a flag", body: "x", labels: ["makina"] })
    const { root } = await remoteFixture()
    await saveIntakeRecord(root, githubRecord(github.url, issue))
    const logs: string[] = []
    const followers = await planFollowers({
      root,
      config: intakeConfig(github, "manual"),
      environment: GITHUB_ENVIRONMENT,
      limits: INTAKE_LIMITS,
      slug: SLUG,
      log: (line) => logs.push(line),
    })
    await followers?.tell("A task is done.")
    await followers?.tell("Another is done.")
    const record = await readIntakeRecord(
      root,
      trackerTarget("github", github.url, REPOSITORY),
      String(issue),
    )
    expect(record?.posted).toHaveLength(2)
    expect(github.comments(issue).map((comment) => comment.body)).toEqual([
      "A task is done.",
      "Another is done.",
    ])
    expect(logs).toEqual([])
  })
})

test("a comment's id that cannot be recorded is logged and never thrown", async () => {
  await withFakeGithub({ repository: REPOSITORY, token: "t" }, async (github) => {
    const issue = github.addIssue({ title: "Add a flag", body: "x", labels: ["makina"] })
    const { root } = await remoteFixture()
    await saveIntakeRecord(root, githubRecord(github.url, issue))
    const logs: string[] = []
    const followers = await planFollowers({
      root,
      config: intakeConfig(github, "manual"),
      environment: GITHUB_ENVIRONMENT,
      limits: INTAKE_LIMITS,
      slug: SLUG,
      log: (line) => logs.push(line),
    })
    // The record is damaged after the followers were found, as another process may do.
    const directory = await intakeDirectory(root, trackerTarget("github", github.url, REPOSITORY))
    await writeFile(join(directory, intakeFileName(String(issue))), "{ not a record")
    await followers?.tell("A task is done.")
    expect(github.comments(issue)).toHaveLength(1)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toStartWith(
      `plan ${SLUG}: the comment it posted on item ${issue} could not be recorded: `,
    )
  })
})
