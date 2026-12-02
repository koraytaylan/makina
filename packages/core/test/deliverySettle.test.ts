import { expect, test } from "bun:test"
import { acquireLock } from "../src/checkpointLock.ts"
import { stoppedReport } from "../src/factoryReport.ts"
import { interruptedCause } from "../src/factoryStop.ts"
import { pathPresent } from "../src/fsPath.ts"
import { gitOk } from "../src/git.ts"
import { branchExists, revParse } from "../src/gitRepository.ts"
import { redactUrlCredentials } from "../src/remoteRepository.ts"
import { mergeOnForge, repositoryState } from "./deliveryFixtures.ts"
import {
  follow,
  REPOSITORY,
  type ReviewFixture,
  reviewFixture,
  savedRun,
  TOKEN,
} from "./deliverySettleFixtures.ts"
import { withFakeGithub } from "./fakeGithub.ts"
import { URL_CREDENTIALS } from "./gitRemoteFixtures.ts"

const GITHUB = { repository: REPOSITORY, token: TOKEN }
const ANA = { login: "ana" }
/** The reason a plugin unload aborts a run's signal with. */
const UNLOADED = "plugin unloaded"

/** Follow a request that must change nothing: the report, and whether the run and repository kept their state. */
async function unchangedFollow(fixture: ReviewFixture, token?: string) {
  const before = await repositoryState(fixture.root)
  const saved = await savedRun(fixture)
  const report = await follow(fixture, token)
  return {
    report,
    unchanged:
      (await repositoryState(fixture.root)) === before &&
      JSON.stringify(await savedRun(fixture)) === JSON.stringify(saved),
  }
}

test("a request closed without merging stops the run and keeps its work and record", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    github.close(fixture.number)
    const report = await follow(fixture)
    const cause = `the pull request ${fixture.url} was closed without being merged`
    expect(report).toBe(
      stoppedReport("code-mode", fixture.slug, {
        situation: "",
        cause,
        kept: "the plan is not landed and its delivery record is kept; running it again delivers it as a new pull request",
        planBranch: fixture.checkpoint.planBranch,
      }),
    )
    const saved = await savedRun(fixture)
    expect([saved?.phase, saved?.stopReason, saved?.delivery]).toEqual([
      "stopped",
      cause,
      fixture.checkpoint.delivery,
    ])
    expect(await pathPresent(fixture.worktree)).toBe(true)
    expect(await branchExists(fixture.root, fixture.checkpoint.planBranch)).toBe(true)
  })
})

test("an open request changes nothing and takes no run lock", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    const release = await acquireLock(fixture.root, fixture.slug)
    try {
      expect(await unchangedFollow(fixture)).toEqual({
        report: `nothing to run: plan ${fixture.slug} is in review; pull request ${fixture.url} is open`,
        unchanged: true,
      })
    } finally {
      await release()
    }
  })
})

test("an open request that conflicts with the base says where to resolve it", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    github.setMergeable(fixture.number, false)
    expect(await unchangedFollow(fixture)).toEqual({
      report: `nothing to run: plan ${fixture.slug} is in review; pull request ${fixture.url} is open and conflicts with main: resolve the conflict on GitHub`,
      unchanged: true,
    })
  })
})

test("changes a trusted reviewer asked for are reported for the feedback round, changing nothing", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    github.submitReview(fixture.number, {
      author: ANA,
      state: "CHANGES_REQUESTED",
      body: "Rename it",
    })
    expect(await unchangedFollow(fixture)).toEqual({
      report: `nothing to run: plan ${fixture.slug} is in review; changes were requested on ${fixture.url} (1 note)`,
      unchanged: true,
    })
  })
})

test("a forge that refuses the look leaves the run in review and never quotes the token", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    const wrong = "wrong-test-token"
    const { report, unchanged } = await unchangedFollow(fixture, wrong)
    expect(report).toStartWith(`refused: could not look at pull request ${fixture.url}: `)
    expect(report).toEndWith(`; plan ${fixture.slug} stays in review`)
    expect(unchanged).toBe(true)
    expect([report, ...fixture.logs].some((line) => line.includes(wrong))).toBe(false)
  })
})

test("a remote URL with a credential reaches no report or log line when its fetch fails", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    await mergeOnForge(fixture, "merge")
    github.merge(fixture.number, fixture.head)
    const url = `https://${URL_CREDENTIALS}@127.0.0.1:1/acme/widgets.git`
    await gitOk(fixture.root, ["remote", "set-url", "origin", url])
    const { report, unchanged } = await unchangedFollow(fixture)
    expect(report).toContain("from the remote origin failed")
    expect(unchanged).toBe(true)
    const lines = [report, ...fixture.logs, ...fixture.posts]
    const leaks = [URL_CREDENTIALS, url, redactUrlCredentials(url), TOKEN]
    expect(lines.filter((line) => leaks.some((leak) => line.includes(leak)))).toEqual([])
  })
})

test("a stop requested before the look changes nothing and asks the forge nothing", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const controller = new AbortController()
    const fixture = await reviewFixture(github, { signal: controller.signal })
    github.close(fixture.number)
    const asked = github.requests.length
    controller.abort(new Error(UNLOADED))
    const { report, unchanged } = await unchangedFollow(fixture)
    expect(report).toBe(
      `stopped safely before settling the pull request ${fixture.url}: ${interruptedCause(UNLOADED)}; nothing changed, and plan ${fixture.slug} stays in review`,
    )
    expect([unchanged, github.requests.length]).toEqual([true, asked])
  })
})

test("a stop requested while a merged settlement waits is honored before the base moves", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const controller = new AbortController()
    const fixture = await reviewFixture(github, {
      signal: controller.signal,
      onPost: () => controller.abort(new Error("stop requested by /makina-stop-plan")),
    })
    github.merge(fixture.number, await mergeOnForge(fixture, "merge"))
    const { report, unchanged } = await unchangedFollow(fixture)
    expect(report).toStartWith(`stopped safely before settling the pull request ${fixture.url}`)
    expect(unchanged).toBe(true)
    expect(await revParse(fixture.root, "HEAD")).toBe(fixture.approval)
  })
})
