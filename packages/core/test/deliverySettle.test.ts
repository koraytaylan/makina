import { expect, spyOn, test } from "bun:test"
import { loadCheckpoint, saveCheckpoint, stopRequestPath } from "../src/checkpoint.ts"
import { acquireLock } from "../src/checkpointLock.ts"
import { stopRequested } from "../src/checkpointStop.ts"
import { interruptedCause } from "../src/factoryStop.ts"
import { pathPresent } from "../src/fsPath.ts"
import { gitOk } from "../src/git.ts"
import { branchExists, revParse } from "../src/gitRepository.ts"
import { redactUrlCredentials } from "../src/remoteRepository.ts"
import { deliveryService } from "../src/services.ts"
import { sha256Hex } from "../src/sha256.ts"
import { parsedLines } from "./configRefusal.ts"
import { mergeOnForge, repositoryState } from "./deliveryFixtures.ts"
import {
  closedStop,
  deliverySettingsLines,
  follow,
  REPOSITORY,
  type ReviewFixture,
  ROUND_ANSWER,
  reviewFixture,
  savedRun,
  TOKEN,
  TOKEN_VARIABLE,
} from "./deliverySettleFixtures.ts"
import { withFakeGithub } from "./fakeGithub.ts"
import { URL_CREDENTIALS } from "./gitRemoteFixtures.ts"
import { required } from "./required.ts"

const GITHUB = { repository: REPOSITORY, token: TOKEN }
/** A reviewer GitHub says may write to the repository. */
const ANA = { login: "ana", permission: "write" } as const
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

test("a closed request with the same number at another GitHub endpoint cannot stop the delivered plan", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    const asked = github.requests.length
    await withFakeGithub(GITHUB, async (other) => {
      const { branch } = fixture.checkpoint.delivery
      other.pushBranch(branch, fixture.head)
      const number = other.openPullRequest({ branch, base: "main" })
      expect(number).toBe(fixture.number)
      other.close(number)
      const config = parsedLines('base_branch = "main"', ...deliverySettingsLines(other))
      const result = await unchangedFollow({ ...fixture, deps: { ...fixture.deps, config } })
      expect(result.report).toContain("delivery destination changed")
      expect(result.unchanged).toBe(true)
      expect(other.requests).toEqual([])
      expect(github.requests).toHaveLength(asked)
    })
  })
})

test("a request closed without merging stops the run, records the close and keeps its work", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    github.close(fixture.number)
    const report = await follow(fixture)
    const { cause, report: stopped } = closedStop(fixture)
    expect(report).toBe(stopped)
    const saved = await savedRun(fixture)
    expect([saved?.phase, saved?.stopReason, saved?.delivery]).toEqual([
      "stopped",
      cause,
      { ...fixture.checkpoint.delivery, closed: true },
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

test("changes a trusted reviewer asked for go on to a feedback round, changing nothing before its run", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    github.submitReview(fixture.number, {
      author: ANA,
      state: "CHANGES_REQUESTED",
      body: "Rename it",
    })
    expect(await unchangedFollow(fixture)).toEqual({ report: ROUND_ANSWER, unchanged: true })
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
    const service = await deliveryService({
      ...fixture.deps,
      environment: { [TOKEN_VARIABLE]: TOKEN },
    })
    fixture.checkpoint.delivery.destination = service.destination
    await saveCheckpoint(fixture.root, fixture.checkpoint)
    const { report, unchanged } = await unchangedFollow(fixture)
    expect(report).toContain("from the remote origin failed")
    expect(unchanged).toBe(true)
    const lines = [report, ...fixture.logs, ...fixture.posts]
    const leaks = [URL_CREDENTIALS, url, redactUrlCredentials(url), TOKEN]
    expect(lines.filter((line) => leaks.some((leak) => line.includes(leak)))).toEqual([])
  })
})

test("a legacy request needs a verified destination before a look, even when its URL still matches", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    const { checkpoint } = fixture
    const destination = required(checkpoint.delivery.destination, "delivery destination")
    checkpoint.delivery.destination = undefined
    await saveCheckpoint(fixture.root, checkpoint)
    const asked = github.requests.length
    const { report, unchanged } = await unchangedFollow(fixture)
    expect(report).toContain("Verify the original request")
    expect(report).toContain(`current destination digest is ${destination}`)
    expect(unchanged).toBe(true)
    expect(github.requests).toHaveLength(asked)
    checkpoint.delivery.destination = destination
    await saveCheckpoint(fixture.root, checkpoint)
    expect(await follow(fixture)).toEndWith("is open")
  })
})

test("a stale look cannot advance the cursor or close the same number at another destination under the lock", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    const { checkpoint } = fixture
    await saveCheckpoint(fixture.root, {
      ...checkpoint,
      delivery: { ...checkpoint.delivery, destination: sha256Hex("other destination") },
    })
    github.addComment(fixture.number, {
      author: { login: "bot", permission: "read" },
      body: "Lint passed",
      at: "2026-02-01T00:00:00Z",
    })
    expect(await unchangedFollow(fixture)).toEqual({
      report: expect.stringContaining("is open"),
      unchanged: true,
    })
    github.close(fixture.number)
    expect(await unchangedFollow(fixture)).toEqual({
      report: expect.stringContaining("left review"),
      unchanged: true,
    })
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

test("advancing an open request cursor keeps stop markers, never rewinds, and tolerates save failures", async () => {
  const checkpointModule = await import("../src/checkpoint.ts")
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    github.addComment(fixture.number, {
      author: { login: "bot", permission: "read" },
      body: "Lint passed",
      at: "2026-02-01T00:00:00Z",
    })
    await Bun.write(stopRequestPath(fixture.root, fixture.slug), JSON.stringify({ by: "chat" }))
    const report = await follow(fixture)
    expect(report).toBe(
      `nothing to run: plan ${fixture.slug} is in review; pull request ${fixture.url} is open`,
    )
    expect(await stopRequested(fixture.root, fixture.slug)).toBe(true)
    expect((await savedRun(fixture))?.delivery?.feedbackCursor).toBe("2026-02-01T00:00:00Z")

    // A newer cursor on disk is never rewound by a stale open-look snapshot.
    const newer = await loadCheckpoint(fixture.root, fixture.slug)
    if (!newer?.delivery) {
      throw new Error("expected saved checkpoint")
    }
    newer.delivery.feedbackCursor = "2026-03-01T00:00:00Z"
    await saveCheckpoint(fixture.root, newer)
    fixture.checkpoint.delivery.feedbackCursor = "2026-01-01T00:00:00Z"
    github.addComment(fixture.number, {
      author: { login: "bot", permission: "read" },
      body: "Older look",
      at: "2026-02-15T00:00:00Z",
    })
    await follow(fixture)
    expect((await savedRun(fixture))?.delivery?.feedbackCursor).toBe("2026-03-01T00:00:00Z")

    // Transient save errors while advancing the open cursor degrade without failing the look.
    fixture.checkpoint.delivery.feedbackCursor = "2026-03-01T00:00:00Z"
    github.addComment(fixture.number, {
      author: { login: "bot", permission: "read" },
      body: "Newer note",
      at: "2026-04-01T00:00:00Z",
    })
    const saveSpy = spyOn(checkpointModule, "saveCheckpoint").mockRejectedValueOnce(
      new Error("disk busy"),
    )
    try {
      expect(await follow(fixture)).toBe(
        `nothing to run: plan ${fixture.slug} is in review; pull request ${fixture.url} is open`,
      )
      expect((await savedRun(fixture))?.delivery?.feedbackCursor).toBe("2026-03-01T00:00:00Z")
    } finally {
      saveSpy.mockRestore()
    }
  })
})

test("an open request remembers more event IDs when the cursor time stays the same", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    const comment = {
      author: { login: "bot", permission: "read" },
      at: "2026-02-01T00:00:00Z",
    } as const
    github.addComment(fixture.number, { ...comment, body: "First" })
    await follow(fixture)
    github.addComment(fixture.number, { ...comment, body: "Second" })
    await follow(fixture)
    expect((await savedRun(fixture))?.delivery?.boundary).toEqual(["comment:1", "comment:2"])
  })
})
