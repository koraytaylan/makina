import { expect, test } from "bun:test"
import { pathPresent } from "../src/fsPath.ts"
import { shortOid } from "../src/git.ts"
import { branchHead, revParse } from "../src/gitRepository.ts"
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

const WITH_TOKEN = { [TOKEN_VARIABLE]: TOKEN }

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
      `delivered: plan ${DELIVERY_SLUG} — 1/1 task(s) landed, 1 gated task(s) skipped, final plan gates passed, pull request ${url} opened from ${DELIVERY_BRANCH} at ${shortOid(fixture.head)}, carrying 1 commit(s) of main that origin does not have yet; it lands on main when the request is merged`,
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
    expect(pull.body).toContain(`\n- ${PLAN_CHECK.name}: ${PLAN_CHECK.command}\n`)
    expect(pull.body).toEndWith(
      "\n\nThis request was opened by makina; it lands on the base branch when it is merged.",
    )
    expect(await fixture.saved()).toMatchObject({
      phase: "review",
      delivery: {
        forge: "github",
        number: 1,
        url,
        branch: DELIVERY_BRANCH,
        head: fixture.head,
        rounds: 0,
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
    const recorded = fixture.checkpoint.delivery
    if (recorded === undefined) {
      throw new Error("the first delivery saved no record")
    }
    fixture.checkpoint.delivery = { ...recorded, rounds: 2, feedbackCursor: "2026-01-01T00:00:00Z" }
    const report = await fixture.deliver(config)
    expect(report).toContain(`pull request ${recorded.url} updated from ${DELIVERY_BRANCH}`)
    expect(() => github.pullRequest(2)).toThrow()
    expect(await fixture.saved()).toMatchObject({
      phase: "review",
      delivery: { number: 1, rounds: 2, feedbackCursor: "2026-01-01T00:00:00Z" },
    })
  }),
)

test(
  "a recorded request that was closed is not reused: a new one is opened and its rounds start again",
  withDelivery(async (fixture, github) => {
    const config = githubDelivery(github.url)
    await fixture.deliver(config)
    github.close(1)
    const recorded = fixture.checkpoint.delivery
    if (recorded === undefined) {
      throw new Error("the first delivery saved no record")
    }
    fixture.checkpoint.delivery = { ...recorded, rounds: 3, feedbackCursor: "2026-01-01T00:00:00Z" }
    const report = await fixture.deliver(config)
    expect(report).toContain(`pull request ${github.url}/${REPOSITORY}/pull/2 opened`)
    const saved = await fixture.saved()
    expect(saved).toMatchObject({ phase: "review", delivery: { number: 2, rounds: 0 } })
    expect(saved?.delivery).not.toHaveProperty("feedbackCursor")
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
