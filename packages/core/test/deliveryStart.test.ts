import { expect, test } from "bun:test"
import { saveCheckpoint } from "../src/checkpoint.ts"
import { acquireLock } from "../src/checkpointLock.ts"
import { answerDeliveredPlan, restStoppedRunInReview } from "../src/deliveryStart.ts"
import { revParse } from "../src/gitRepository.ts"
import { mergeOnForge, repositoryState } from "./deliveryFixtures.ts"
import {
  REPOSITORY,
  type ReviewFixture,
  reviewFixture,
  savedRun,
  TOKEN,
  TOKEN_VARIABLE,
} from "./deliverySettleFixtures.ts"
import { withEnv } from "./env.ts"
import { withFakeGithub } from "./fakeGithub.ts"

const GITHUB = { repository: REPOSITORY, token: TOKEN }
const ANA = { login: "ana" }
/** The cause a feedback round that could not be answered stops its run with. */
const STOP_CAUSE = "feedback round 1/5 could not be answered"

/** Save the fixture's run stopped with its delivery record kept, as an unanswered round leaves it. */
async function stopRun(fixture: ReviewFixture): Promise<void> {
  await saveCheckpoint(fixture.root, {
    ...fixture.checkpoint,
    phase: "stopped",
    stopReason: STOP_CAUSE,
  })
}

/** Answer the start of the fixture's plan with the forge token set. */
function answer(
  fixture: ReviewFixture,
  options: { withoutRound?: boolean; token?: string } = {},
): Promise<string | undefined> {
  return withEnv({ [TOKEN_VARIABLE]: options.token ?? TOKEN }, () =>
    answerDeliveredPlan(fixture.deps, options.withoutRound),
  )
}

/** Answer a start that must change nothing: the answer, and whether the run and repository kept their state. */
async function unchangedAnswer(fixture: ReviewFixture, token?: string) {
  const before = await repositoryState(fixture.root)
  const saved = JSON.stringify(await savedRun(fixture))
  const answered = await answer(fixture, { token })
  return {
    answered,
    unchanged:
      (await repositoryState(fixture.root)) === before &&
      JSON.stringify(await savedRun(fixture)) === saved,
  }
}

test("a stopped run whose request was merged meanwhile rests in review again and is landed by the look", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    await stopRun(fixture)
    const commit = await mergeOnForge(fixture, "merge")
    github.merge(fixture.number, commit)
    expect(await answer(fixture)).toStartWith(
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

test("a stopped run whose request is open or closed is left for an ordinary resume", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    await stopRun(fixture)
    expect(await unchangedAnswer(fixture)).toEqual({ answered: undefined, unchanged: true })
    github.close(fixture.number)
    expect(await unchangedAnswer(fixture)).toEqual({ answered: undefined, unchanged: true })
  })
})

test("a stopped run is left for an ordinary resume when the forge refuses the look, and no line quotes the token", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    await stopRun(fixture)
    const commit = await mergeOnForge(fixture, "merge")
    github.merge(fixture.number, commit)
    const wrong = "wrong-test-token"
    expect(await unchangedAnswer(fixture, wrong)).toEqual({ answered: undefined, unchanged: true })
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
      expect(await unchangedAnswer(fixture)).toEqual({ answered: undefined, unchanged: true })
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
    expect(await unchangedAnswer(fixture)).toEqual({ answered: undefined, unchanged: true })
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
    expect(await unchangedAnswer(fixture)).toEqual({ answered: undefined, unchanged: true })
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
    expect(await unchangedAnswer(fixture)).toEqual({ answered: undefined, unchanged: true })
    const before = await repositoryState(fixture.root)
    expect(await answer(fixture, { withoutRound: true })).toBe(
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
    expect(await answer(fixture, { withoutRound: true })).toStartWith(
      `completed: plan ${fixture.slug} — pull request ${fixture.url} was merged`,
    )
    expect((await savedRun(fixture))?.phase).toBe("landed")
  })
})
