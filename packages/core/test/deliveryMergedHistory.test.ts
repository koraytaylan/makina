import { expect, test } from "bun:test"
import { join } from "node:path"
import { MAX_MERGE_SEARCH_COMMITS } from "../src/deliveryMerged.ts"
import { pathPresent } from "../src/fsPath.ts"
import { gitOk, gitOkWithInput } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { commitFile, mergeOnForge } from "./deliveryFixtures.ts"
import {
  REPOSITORY,
  type ReviewFixture,
  refusedSettlement,
  reviewFixture,
  settled,
  TOKEN,
  unheldChangesRefusal,
} from "./deliverySettleFixtures.ts"
import { withFakeGithub } from "./fakeGithub.ts"

const GITHUB = { repository: REPOSITORY, token: TOKEN }

/** The clone that plays the forge, once {@link mergeOnForge} made it. */
function forgeCheckout(fixture: ReviewFixture): string {
  return join(fixture.parent, "forge")
}

/** Push the forge clone's head as the remote base, replacing what the remote had; the new remote base. */
async function replaceRemoteBase(fixture: ReviewFixture): Promise<string> {
  const clone = forgeCheckout(fixture)
  await gitOk(clone, ["push", "-q", "--force", "origin", "HEAD:refs/heads/main"])
  return revParse(clone, "HEAD")
}

test("a squash merge is still proven after someone reverted it on the remote base: the base follows and the plan is landed", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    await mergeOnForge(fixture, "squash")
    await gitOk(forgeCheckout(fixture), ["revert", "--no-edit", "HEAD"])
    const reverted = await replaceRemoteBase(fixture)
    github.merge(fixture.number)
    const outcome = await settled(fixture)
    expect([outcome.phase, outcome.head, outcome.branch]).toEqual(["landed", reverted, false])
    // The base is the remote's, revert included: the plan's own file is gone again.
    expect(await pathPresent(join(fixture.root, "task.txt"))).toBe(false)
  })
})

test("a remote base replaced by an unrelated history is a fault of the look: nothing changes and the run stays in review", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    await mergeOnForge(fixture, "squash")
    const clone = forgeCheckout(fixture)
    await gitOk(clone, ["checkout", "-q", "--orphan", "unrelated"])
    await commitFile(clone, "start.txt", "another project")
    await replaceRemoteBase(fixture)
    github.merge(fixture.number)
    const { report, ...left } = await refusedSettlement(fixture)
    expect(left).toEqual({ phase: "review", unchanged: true, worktree: true })
    expect(report).toStartWith(`refused: could not look at pull request ${fixture.url}: `)
    expect(report).toContain("unrelated histories")
    expect(report).toEndWith(`; plan ${fixture.slug} stays in review`)
  })
})

/**
 * Add `count` commits on top of the forge clone's base in one `git fast-import`: the first rewrites
 * the plan's own file, so merging the request's head into any of them changes it, and none of them
 * is taken for the commit that merged the request.
 */
async function laterCommitsOnForge(fixture: ReviewFixture, count: number): Promise<void> {
  const rewrite = "someone else's rewrite of the task\n"
  const commits = Array.from({ length: count }, (_, index) => {
    const message = `later ${index + 1}\n`
    const lines = [
      "commit refs/heads/main",
      `committer forge <forge@example.invalid> ${FIRST_LATER_COMMIT_AT + index} +0000`,
      `data ${message.length}`,
      message,
    ]
    if (index === 0) {
      lines.push(
        "from refs/heads/main^0",
        "M 100644 inline task.txt",
        `data ${rewrite.length}`,
        rewrite,
      )
    }
    return lines.join("\n")
  })
  const clone = forgeCheckout(fixture)
  await gitOkWithInput(clone, ["fast-import", "--quiet"], `${commits.join("\n")}\n`)
  await gitOk(clone, ["reset", "-q", "--hard", "refs/heads/main"])
}

/** When the first of the later commits was made, in seconds since the epoch. */
const FIRST_LATER_COMMIT_AT = 1_700_000_000
/** Room for one search of the whole bound, a Git process per commit, on a loaded machine. */
const BOUND_TEST_TIMEOUT_MS = 30_000

test(
  "the commit that merged a request is searched for among the newest commits of the remote base only: a merge further back is refused and nothing changes",
  async () => {
    await withFakeGithub(GITHUB, async (github) => {
      const fixture = await reviewFixture(github)
      await mergeOnForge(fixture, "squash")
      // The squash commit is the first one past the bound, behind as many commits as are searched.
      await laterCommitsOnForge(fixture, MAX_MERGE_SEARCH_COMMITS)
      await replaceRemoteBase(fixture)
      github.merge(fixture.number)
      expect(await refusedSettlement(fixture)).toEqual({
        report: unheldChangesRefusal(fixture),
        phase: "review",
        unchanged: true,
        worktree: true,
      })
    })
  },
  BOUND_TEST_TIMEOUT_MS,
)
