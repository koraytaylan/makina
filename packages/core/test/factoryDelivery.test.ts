import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { pathPresent } from "../src/fsPath.ts"
import { shortOid } from "../src/git.ts"
import { branchHead, revParse } from "../src/gitRepository.ts"
import { intakeDirectory, intakeFileName, saveIntakeRecord } from "../src/intakeRecord.ts"
import { SHA256_OID_LENGTH } from "./checkpointFixtures.ts"
import { parsedLines } from "./configRefusal.ts"
import { withEnv } from "./env.ts"
import {
  BASE_BRANCH_LINE,
  DELIVERY_BRANCH,
  DELIVERY_SLUG,
  type DeliveryFixture,
  deliveryFixture,
  deliveryLines,
  githubDelivery,
  githubLines,
  LANDED_TASK,
  PLAN_CHECK,
  PLAN_TITLE,
  REPOSITORY,
  SKIPPED_TASK,
  TOKEN,
  TOKEN_VARIABLE,
} from "./factoryDeliveryFixture.ts"
import { type FakeGithub, withFakeGithub } from "./fakeGithub.ts"
import { withFakeGitlab } from "./fakeGitlab.ts"
import { remoteRef } from "./gitRemoteFixtures.ts"
import { githubTarget, JIRA } from "./intakeFixture.ts"
import { required } from "./required.ts"

const WITH_TOKEN = { [TOKEN_VARIABLE]: TOKEN }
/** A word with which GitHub or GitLab closes an issue a request's body names. */
const CLOSING_KEYWORD = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b/u
/** The tool's name in any case: no text of a request holds it. */
const NAMES_THE_TOOL = /makina/iu

/** Run `body` against a fresh fixture and a fake GitHub that reads the fixture's remote. */
function withDelivery(body: (fixture: DeliveryFixture, github: FakeGithub) => Promise<void>) {
  return async () => {
    const fixture = await deliveryFixture()
    await withFakeGithub(
      { repository: REPOSITORY, token: TOKEN, bareRepository: fixture.remote.remote },
      (github) => withEnv(WITH_TOKEN, () => body(fixture, github)),
    )
  }
}

test(
  "a delivery pushes the completion commit as the plan branch, opens its pull request and rests in review",
  withDelivery(async (fixture, github) => {
    const report = await fixture.deliver(githubDelivery(github.url))
    const url = `${github.url}/${REPOSITORY}/pull/1`
    expect(report).toBe(
      `delivered: plan ${DELIVERY_SLUG} — 1/1 task(s) landed, 1 gated task(s) skipped, final plan gates passed on the combined tree, pull request ${url} opened from ${DELIVERY_BRANCH} at ${shortOid(fixture.head)}, carrying 1 commit(s) of main that origin does not have yet; it lands on main when the request is merged`,
    )
    expect(await remoteRef(fixture.remote, `refs/heads/${DELIVERY_BRANCH}`)).toBe(fixture.head)
    expect(await remoteRef(fixture.remote, "refs/heads/main")).toBe(fixture.remoteBase)
    const pull = github.pullRequest(1)
    expect(pull).toMatchObject({
      title: `chore: land plan ${DELIVERY_SLUG}`,
      branch: DELIVERY_BRANCH,
      base: "main",
      draft: false,
      head: fixture.head,
    })
    expect(pull.body).toStartWith(
      [
        `Plan ${DELIVERY_SLUG}: ${PLAN_TITLE}`,
        `Tasks landed:\n- ${LANDED_TASK.id}: ${LANDED_TASK.title}`,
        `Gated tasks skipped:\n- ${SKIPPED_TASK}`,
        "Final plan gates passed:\n",
      ].join("\n\n"),
    )
    // A gate's name and command are code: nothing in them is a name to notify or an issue to link.
    expect(pull.body).toContain(`\n- \`${PLAN_CHECK.name}\`: \`${PLAN_CHECK.command}\`\n`)
    expect(pull.body).toEndWith(
      "\n\nThis request was opened by an automated run of the plan; it lands on the base branch when it is merged.",
    )
    // Like every comment, the request's own text names the work and never the tool.
    expect(`${pull.title}\n${pull.body}`).not.toMatch(NAMES_THE_TOOL)
    expect(await fixture.saved()).toMatchObject({
      phase: "review",
      delivery: {
        forge: "github",
        number: 1,
        url,
        branch: DELIVERY_BRANCH,
        head: fixture.head,
        rounds: 0,
        // The request is open, and the record says so: a mode may resume a later stop of this run.
        closed: false,
      },
    })
    // Nothing is merged: the base checkout and the plan branch stay. The plan checkout is gone.
    expect(await revParse(fixture.root, "HEAD")).toBe(fixture.base)
    expect(await branchHead(fixture.root, DELIVERY_BRANCH)).toBe(fixture.head)
    expect(await pathPresent(fixture.worktree)).toBe(false)
    expect(fixture.stages.map((event) => event.stage)).toEqual(["deliver", "done"])
    // The token reaches no report, checkpoint or log line.
    const written = [report, JSON.stringify(await fixture.saved()), ...fixture.logs].join("\n")
    expect(written).not.toContain(TOKEN)
  }),
)

test(
  "a draft delivery opens a draft request, and a merge landing strategy names the merge subject",
  withDelivery(async (fixture, github) => {
    const config = githubDelivery(github.url, "draft = true")
    config.landStrategy = "merge"
    await fixture.deliver(config)
    expect(github.pullRequest(1)).toMatchObject({
      draft: true,
      title: `chore: merge plan ${DELIVERY_SLUG}`,
    })
  }),
)

test(
  "delivering again updates the same open request and keeps its rounds and feedback cursor",
  withDelivery(async (fixture, github) => {
    const config = githubDelivery(github.url)
    await fixture.deliver(config)
    const recorded = required(fixture.checkpoint.delivery, "the first delivery's record")
    fixture.checkpoint.delivery = {
      ...recorded,
      rounds: 2,
      notifiedReviewLimit: 2,
      answered: ["review:1"],
      feedbackCursor: "2026-01-01T00:00:00Z",
    }
    const report = await fixture.deliver(config)
    expect(report).toContain(`pull request ${recorded.url} updated from ${DELIVERY_BRANCH}`)
    expect(() => github.pullRequest(2)).toThrow()
    expect(await fixture.saved()).toMatchObject({
      phase: "review",
      delivery: {
        number: 1,
        rounds: 2,
        notifiedReviewLimit: 2,
        answered: ["review:1"],
        feedbackCursor: "2026-01-01T00:00:00Z",
      },
    })
  }),
)

test(
  "a recorded request that was closed is not reused: a new one is opened and its rounds start again",
  withDelivery(async (fixture, github) => {
    const config = githubDelivery(github.url)
    await fixture.deliver(config)
    github.close(1)
    const recorded = required(fixture.checkpoint.delivery, "the first delivery's record")
    // As the look that found it closed leaves the record.
    fixture.checkpoint.delivery = {
      ...recorded,
      rounds: 3,
      notifiedReviewLimit: 3,
      feedbackCursor: "2026-01-01T00:00:00Z",
      closed: true,
    }
    const report = await fixture.deliver(config)
    expect(report).toContain(`pull request ${github.url}/${REPOSITORY}/pull/2 opened`)
    const saved = await fixture.saved()
    expect(saved).toMatchObject({
      phase: "review",
      delivery: { number: 2, rounds: 0, closed: false },
    })
    expect(saved?.delivery).not.toHaveProperty("feedbackCursor")
    expect(saved?.delivery).not.toHaveProperty("notifiedReviewLimit")
  }),
)

test(
  "a delivery that finds merged a request whose close was seen records that it is no longer closed",
  withDelivery(async (fixture, github) => {
    const config = githubDelivery(github.url)
    await fixture.deliver(config)
    const recorded = required(fixture.checkpoint.delivery, "the first delivery's record")
    // A look saw the request closed; a person reopened and merged it since.
    fixture.checkpoint.delivery = { ...recorded, closed: true }
    github.merge(1)
    expect(await fixture.deliver(config)).toContain("pull request 1, which is merged")
    expect(await fixture.saved()).toMatchObject({ phase: "stopped", delivery: { closed: false } })
  }),
)

/** The settings of a delivery to `github` whose work comes from a tracker: the `[source]` lines given. */
function trackerDelivery(github: FakeGithub, ...source: string[]) {
  return parsedLines(
    BASE_BRANCH_LINE,
    ...githubLines(github.url),
    "[jira]",
    'site = "https://example.atlassian.net"',
    'email_env = "JIRA_EMAIL"',
    'token_env = "JIRA_TOKEN"',
    ...deliveryLines(),
    "[source]",
    'approve = "manual"',
    ...source,
  )
}

/** Save the intake record of an item whose approved batch published the fixture's plan. */
async function takeItem(root: string, target: typeof JIRA, key: string, url: string) {
  await saveIntakeRecord(root, {
    ...target,
    key,
    url,
    title: "A TITLE ANYONE MAY HAVE WRITTEN",
    digest: "a".repeat(SHA256_OID_LENGTH),
    state: "approved",
    attempts: 1,
    branch: "plans/taken-item",
    plans: [DELIVERY_SLUG],
  })
}

test(
  "a plan taken from a Jira issue names the issue: its key ends the title and its link is in the body",
  withDelivery(async (fixture, github) => {
    const url = "https://example.atlassian.net/browse/ABC-12"
    await takeItem(fixture.root, JIRA, "ABC-12", url)
    await fixture.deliver(trackerDelivery(github, 'kind = "jira"', 'jql = "project = ABC"'))
    const pull = github.pullRequest(1)
    expect(pull.title).toBe(`chore: land plan ${DELIVERY_SLUG} (ABC-12)`)
    expect(pull.body).toStartWith(
      `Plan ${DELIVERY_SLUG}: ${PLAN_TITLE}\n\nTracker item: ABC-12 ${url}\n\nTasks landed:\n`,
    )
    expect(`${pull.title}${pull.body}`).not.toContain("ANYONE MAY HAVE WRITTEN")
  }),
)

test(
  "a plan taken from a GitHub issue links it in the body, without a closing keyword, and keeps its title",
  withDelivery(async (fixture, github) => {
    const url = `https://github.example/${REPOSITORY}/issues/7`
    await takeItem(fixture.root, githubTarget(github), "7", url)
    // A record whose key is not a Jira key never reaches a title, whatever its source says.
    await takeItem(fixture.root, githubTarget(github), "8", `${url}8`)
    await fixture.deliver(trackerDelivery(github, 'kind = "github"', 'labels = ["makina"]'))
    const pull = github.pullRequest(1)
    expect(pull.title).toBe(`chore: land plan ${DELIVERY_SLUG}`)
    expect(pull.body).toContain(`\n\nTracker item: 7 ${url}\n\n`)
    expect(pull.body.toLowerCase()).not.toMatch(CLOSING_KEYWORD)
  }),
)

test(
  "a delivery tells the item its plan came from where the request is, and tells it once",
  withDelivery(async (fixture, github) => {
    const issue = github.addIssue({ title: "Add a flag", labels: ["makina"] })
    const url = `${github.url}/${REPOSITORY}/issues/${issue}`
    await takeItem(fixture.root, githubTarget(github), String(issue), url)
    const config = trackerDelivery(github, 'kind = "github"', 'labels = ["makina"]')
    const report = await fixture.deliver(config)
    const request = `${github.url}/${REPOSITORY}/pull/${issue + 1}`
    expect(report).toContain(`pull request ${request} opened`)
    const told = `Plan ${DELIVERY_SLUG} is delivered as the pull request ${request}. It lands on main when that request is merged.`
    expect(github.comments(issue).map((comment) => comment.body)).toEqual([told])
    // The request is open already, so a second delivery updates it and tells nothing again.
    expect(await fixture.deliver(config)).toContain(`${request} updated`)
    expect(github.comments(issue)).toHaveLength(1)
    expect(fixture.logs.join("\n")).not.toContain("was not told")
  }),
)

test(
  "a plan no tracker item published, or whose intake record cannot be read, is delivered without a reference",
  withDelivery(async (fixture, github) => {
    const config = trackerDelivery(github, 'kind = "jira"', 'jql = "project = ABC"')
    await fixture.deliver(config)
    expect(github.pullRequest(1).body).not.toContain("Tracker item")
    github.close(1)
    // As the look that found it closed leaves the record: the next delivery opens a new request.
    fixture.checkpoint.delivery = {
      ...required(fixture.checkpoint.delivery, "the record"),
      closed: true,
    }
    const directory = await intakeDirectory(fixture.root, JIRA)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, intakeFileName("ABC-12")), "{ not a record")
    const report = await fixture.deliver(config)
    expect(report).toContain("pull/2 opened")
    expect(github.pullRequest(2).title).toBe(`chore: land plan ${DELIVERY_SLUG}`)
    expect(github.pullRequest(2).body).not.toContain("Tracker item")
    expect(fixture.logs.join("\n")).toContain("the request names no tracker item: ")
  }),
)

test("a GitLab delivery opens a merge request on the project the settings name", async () => {
  const fixture = await deliveryFixture()
  await withFakeGitlab({ project: "group/widgets", token: TOKEN }, async (gitlab) => {
    const config = parsedLines(
      BASE_BRANCH_LINE,
      "[gitlab]",
      `token_env = "${TOKEN_VARIABLE}"`,
      `api_url = "${gitlab.url}"`,
      'project = "group/widgets"',
      ...deliveryLines().map((line) => line.replace('"github"', '"gitlab"')),
    )
    const report = await withEnv(WITH_TOKEN, () => fixture.deliver(config))
    expect(report).toContain(", merge request ")
    expect(report).toContain(` opened from ${DELIVERY_BRANCH} at ${shortOid(fixture.head)}`)
    expect(gitlab.mergeRequest(1)).toMatchObject({ sourceBranch: DELIVERY_BRANCH })
    expect(await fixture.saved()).toMatchObject({
      phase: "review",
      delivery: { forge: "gitlab", number: 1, head: fixture.head },
    })
  })
})
