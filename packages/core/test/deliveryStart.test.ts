import { expect, test } from "bun:test"
import { saveCheckpoint } from "../src/checkpoint.ts"
import { acquireLock } from "../src/checkpointLock.ts"
import { restStoppedRunInReview } from "../src/deliveryStart.ts"
import { revParse } from "../src/gitRepository.ts"
import { mergeOnForge, repositoryState } from "./deliveryFixtures.ts"
import {
  closedStop,
  REPOSITORY,
  type ReviewFixture,
  reviewFixture,
  STOP_CAUSE,
  savedRun,
  startAnswer,
  stopRun,
  TOKEN,
  unchangedStart,
} from "./deliverySettleFixtures.ts"
import { withFakeGithub } from "./fakeGithub.ts"

const GITHUB = { repository: REPOSITORY, token: TOKEN }
/** A reviewer GitHub says may write to the repository. */
const ANA = { login: "ana", permission: "write" } as const

test("a stopped run whose request was merged meanwhile rests in review again and is landed by the look", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    await stopRun(fixture)
    const commit = await mergeOnForge(fixture, "merge")
    github.merge(fixture.number, commit)
    expect(await startAnswer(fixture)).toStartWith(
      `completed: plan ${fixture.slug} — pull request ${fixture.url} was merged`,
    )
    const saved = await savedRun(fixture)
    expect(saved?.phase).toBe("landed")
    expect(saved?.stopReason).toBeUndefined()
    expect(await revParse(fixture.root, "HEAD")).toBe(commit)
    expect(fixture.logs).toContain(
      `${fixture.slug}: the pull request ${fixture.url} was merged while the run was stopped; the run rests in review again, so the merge lands the plan`,
    )
  })
})

test("a stopped run whose request is open is left for an ordinary resume", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    await stopRun(fixture)
    expect(await unchangedStart(fixture)).toEqual({ answered: undefined, unchanged: true })
  })
})

/**
 * Answer the first start of the fixture's stopped run after its request was closed: what the start
 * was answered, what the run and its record say, and whether the repository and the forge's
 * requests stayed as they were.
 */
async function firstStartAfterClose(fixture: ReviewFixture) {
  fixture.github.close(fixture.number)
  const before = await repositoryState(fixture.root)
  const answered = await startAnswer(fixture)
  const saved = await savedRun(fixture)
  return {
    answered,
    run: [saved?.phase, saved?.stopReason, saved?.delivery?.closed],
    repositoryKept: (await repositoryState(fixture.root)) === before,
    written: fixture.github.requests.filter((request) => request.method !== "GET"),
  }
}

test("a stopped run whose request was closed meanwhile is stopped on that close at its first start: the record says so, and nothing is pushed or opened", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    // As a delivery leaves the record of a request it opened.
    fixture.checkpoint.delivery.closed = false
    await stopRun(fixture)
    const { cause, report } = closedStop(fixture)
    expect(await firstStartAfterClose(fixture)).toEqual({
      answered: report,
      run: ["stopped", cause, true],
      repositoryKept: true,
      written: [],
    })
    // The close was told, so the next start is the ordinary resume that delivers the plan anew.
    expect(await unchangedStart(fixture)).toEqual({ answered: undefined, unchanged: true })
  })
})

test("a record an older version wrote counts as a close not yet seen: its first start stops on it too", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    expect(fixture.checkpoint.delivery).not.toHaveProperty("closed")
    await stopRun(fixture)
    const { cause, report } = closedStop(fixture)
    expect(await firstStartAfterClose(fixture)).toMatchObject({
      answered: report,
      run: ["stopped", cause, true],
    })
    expect(await unchangedStart(fixture)).toEqual({ answered: undefined, unchanged: true })
  })
})

test("a stopped run whose lock is held is not stopped on a close: its holder decides", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    await stopRun(fixture)
    github.close(fixture.number)
    const release = await acquireLock(fixture.root, fixture.slug)
    try {
      expect(await unchangedStart(fixture)).toEqual({ answered: undefined, unchanged: true })
    } finally {
      await release()
    }
  })
})

test("a stopped run is left for an ordinary resume when the forge refuses the look, and no line quotes the token", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    await stopRun(fixture)
    const commit = await mergeOnForge(fixture, "merge")
    github.merge(fixture.number, commit)
    const wrong = "wrong-test-token"
    expect(await unchangedStart(fixture, { token: wrong })).toEqual({
      answered: undefined,
      unchanged: true,
    })
    expect(fixture.logs.some((line) => line.includes("following pull request"))).toBe(true)
    expect(fixture.logs.some((line) => line.includes(wrong))).toBe(false)
  })
})

test("a stopped run whose lock is held is left to its holder, even when its request merged", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    await stopRun(fixture)
    const commit = await mergeOnForge(fixture, "merge")
    github.merge(fixture.number, commit)
    const release = await acquireLock(fixture.root, fixture.slug)
    try {
      expect(await unchangedStart(fixture)).toEqual({ answered: undefined, unchanged: true })
    } finally {
      await release()
    }
  })
})

test("a stopped run that keeps a feedback round's answer is left to the round's resume and asks the forge nothing", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    const { delivery } = fixture.checkpoint
    await saveCheckpoint(fixture.root, {
      ...fixture.checkpoint,
      phase: "stopped",
      stopReason: STOP_CAUSE,
      delivery: { ...delivery, round: { kept: delivery.head, gated: true } },
    })
    const commit = await mergeOnForge(fixture, "merge")
    github.merge(fixture.number, commit)
    const asked = github.requests.length
    expect(await unchangedStart(fixture)).toEqual({ answered: undefined, unchanged: true })
    expect(github.requests.length).toBe(asked)
  })
})

test("a run that left its stop while its request was looked at is not saved in review", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    const { checkpoint, deps } = fixture
    const stopped = { ...checkpoint, phase: "stopped" as const, stopReason: STOP_CAUSE }
    // The run another process landed, and a run delivered again as another request, meanwhile.
    const landed = { ...checkpoint, phase: "landed" as const }
    await saveCheckpoint(fixture.root, landed)
    expect((await restStoppedRunInReview(deps, stopped))?.phase).toBe("landed")
    expect((await savedRun(fixture))?.phase).toBe("landed")
    const other = {
      ...stopped,
      delivery: { ...stopped.delivery, number: stopped.delivery.number + 1 },
    }
    await saveCheckpoint(fixture.root, other)
    expect((await restStoppedRunInReview(deps, stopped))?.phase).toBe("stopped")
    expect((await savedRun(fixture))?.delivery?.number).toBe(other.delivery.number)
    expect((await savedRun(fixture))?.stopReason).toBe(STOP_CAUSE)
    expect(fixture.logs.some((line) => line.includes("rests in review again"))).toBe(false)
  })
})

test("a run a closed request stopped, saved in review again once that request merged, no longer says it was closed", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    const { checkpoint, deps } = fixture
    // As the look that found the request closed left the run; a person reopened and merged it since.
    const stopped = {
      ...checkpoint,
      phase: "stopped" as const,
      stopReason: STOP_CAUSE,
      delivery: { ...checkpoint.delivery, closed: true },
    }
    await saveCheckpoint(fixture.root, stopped)
    expect(await restStoppedRunInReview(deps, stopped)).toMatchObject({
      phase: "review",
      delivery: { number: fixture.number, closed: false },
    })
    expect((await savedRun(fixture))?.delivery?.closed).toBe(false)
  })
})

test("a stop requested before a merged stopped run is saved leaves it stopped", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const controller = new AbortController()
    const fixture = await reviewFixture(github, { signal: controller.signal })
    await stopRun(fixture)
    const stopped = await savedRun(fixture)
    if (stopped?.delivery === undefined) {
      throw new Error("the stopped run has no delivery record")
    }
    controller.abort(new Error("stop"))
    const kept = await restStoppedRunInReview(fixture.deps, {
      ...stopped,
      delivery: stopped.delivery,
    })
    expect(kept?.phase).toBe("stopped")
    expect((await savedRun(fixture))?.phase).toBe("stopped")
    expect((await savedRun(fixture))?.stopReason).toBe(STOP_CAUSE)
  })
})

test("a stopped run that was never delivered asks the forge nothing", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    const { slug, planDir, baseBranch, base, planBranch, integrationWorktree, tasks } =
      fixture.checkpoint
    await saveCheckpoint(fixture.root, {
      ...{ slug, planDir, baseBranch, base, planBranch, integrationWorktree, tasks },
      ...{ phase: "stopped", stopReason: STOP_CAUSE, startedAt: 0, updatedAt: 0 },
    })
    const asked = github.requests.length
    expect(await unchangedStart(fixture)).toEqual({ answered: undefined, unchanged: true })
    expect(github.requests.length).toBe(asked)
  })
})

test("changes a reviewer asked for go on to a run, unless the look alone is asked for, which starts no round", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    github.submitReview(fixture.number, {
      author: ANA,
      state: "CHANGES_REQUESTED",
      body: "Rename it",
    })
    expect(await unchangedStart(fixture)).toEqual({ answered: undefined, unchanged: true })
    const before = await repositoryState(fixture.root)
    expect(await startAnswer(fixture, { withoutRound: true })).toBe(
      `nothing to run: plan ${fixture.slug} is in review; changes are requested on the pull request ${fixture.url}, and this look starts no feedback round for them: /makina-implement ${fixture.slug} runs it`,
    )
    expect(await repositoryState(fixture.root)).toBe(before)
    expect((await savedRun(fixture))?.phase).toBe("review")
  })
})

test("a look asked for alone still settles a request that merged", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    const commit = await mergeOnForge(fixture, "merge")
    github.merge(fixture.number, commit)
    expect(await startAnswer(fixture, { withoutRound: true })).toStartWith(
      `completed: plan ${fixture.slug} — pull request ${fixture.url} was merged`,
    )
    expect((await savedRun(fixture))?.phase).toBe("landed")
  })
})

test("an un-gated stopped round settles a merged request instead of resuming locally", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    const { delivery } = fixture.checkpoint
    await saveCheckpoint(fixture.root, {
      ...fixture.checkpoint,
      phase: "stopped",
      stopReason: STOP_CAUSE,
      delivery: { ...delivery, round: { kept: delivery.head } },
    })
    const commit = await mergeOnForge(fixture, "merge")
    github.merge(fixture.number, commit)
    const report = await startAnswer(fixture)
    expect(report).toStartWith(`completed: plan ${fixture.slug} — pull request ${fixture.url}`)
    expect((await savedRun(fixture))?.phase).toBe("landed")
  })
})

test("a mode look-only check on a feedback-stopped plan settles a merged request and skips open", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    fixture.checkpoint.delivery.feedbackStopped = true
    await stopRun(fixture)
    const open = await unchangedStart(fixture, { byMode: true, withoutRound: true })
    expect([open.unchanged, open.answered?.includes("a feedback round")]).toEqual([true, true])
    const commit = await mergeOnForge(fixture, "merge")
    github.merge(fixture.number, commit)
    const merged = await startAnswer(fixture, { byMode: true, withoutRound: true })
    expect(merged).toStartWith(`completed: plan ${fixture.slug} — pull request ${fixture.url}`)
  })
})
