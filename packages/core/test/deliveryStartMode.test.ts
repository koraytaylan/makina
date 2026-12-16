/**
 * A mode's start of a delivered plan, auto mode's or the watch's: a run whose record says its
 * request's close was seen is left for a person, on the record the start reads and on the one it
 * reads again after its look at the request.
 */
import { expect, test } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { CHECKPOINT_FILE, saveCheckpoint, slugDir } from "../src/checkpoint.ts"
import { deliveryRecordIssue } from "../src/deliveryRecord.ts"
import { feedbackLeftForPerson } from "../src/deliverySettlement.ts"
import type { FactoryDeps } from "../src/factoryTypes.ts"
import { isFeedbackRun } from "../src/feedbackAdmission.ts"
import { mergeOnForge } from "./deliveryFixtures.ts"
import {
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

/** Why a mode leaves the fixture's plan once its record says the close was seen. */
function leftForPerson(fixture: ReviewFixture): string {
  const { slug, url } = fixture
  return `${slug} is left for you: its pull request ${url} was closed without being merged when makina last looked, and /makina-implement ${slug} looks again and, if it is still closed, delivers the plan as a new pull request`
}

test("a mode's start of a stopped run whose record says the close was seen starts nothing and asks the forge nothing: the plan is left for a person, whose own start is the ordinary resume", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    fixture.checkpoint.delivery.closed = true
    await stopRun(fixture)
    github.close(fixture.number)
    const asked = github.requests.length
    expect(await unchangedStart(fixture, { byMode: true })).toEqual({
      answered: leftForPerson(fixture),
      unchanged: true,
    })
    expect(github.requests.length).toBe(asked)
    expect(await unchangedStart(fixture)).toEqual({ answered: undefined, unchanged: true })
  })
})

/**
 * The fixture's dependencies, whose settings are first read as another start marks the run's record:
 * the look reads them after the start loaded the record, so the start holds one that does not say yet
 * that the close was seen.
 */
function markedDuringLook(fixture: ReviewFixture): FactoryDeps {
  const { config } = fixture.deps
  const path = join(slugDir(fixture.root, fixture.slug), CHECKPOINT_FILE)
  let marked = false
  return Object.defineProperty({ ...fixture.deps }, "config", {
    get: () => {
      if (!marked) {
        marked = true
        const saved = JSON.parse(readFileSync(path, "utf8"))
        writeFileSync(
          path,
          JSON.stringify({ ...saved, delivery: { ...saved.delivery, closed: true } }),
        )
      }
      return config
    },
  })
}

test("a mode's start that chose the plan before another start marked its record leaves it too, and opens nothing", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    fixture.checkpoint.delivery.closed = false
    await stopRun(fixture)
    github.close(fixture.number)
    const start = { byMode: true, deps: markedDuringLook(fixture) }
    expect(await startAnswer(fixture, start)).toBe(leftForPerson(fixture))
    const saved = await savedRun(fixture)
    expect([saved?.phase, saved?.stopReason, saved?.delivery?.closed]).toEqual([
      "stopped",
      STOP_CAUSE,
      true,
    ])
    expect(github.requests.filter((request) => request.method !== "GET")).toEqual([])
  })
})

test("a stopped feedback run is skipped by modes, recognized by isFeedbackRun, and resumed manually", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    fixture.checkpoint.delivery.feedbackStopped = true
    await stopRun(fixture)
    expect(isFeedbackRun(fixture.checkpoint)).toBe(true)
    expect(deliveryRecordIssue(fixture.checkpoint.delivery)).toBeUndefined()
    expect(deliveryRecordIssue({ ...fixture.checkpoint.delivery, feedbackStopped: false })).toBe(
      "delivery.feedbackStopped is not true",
    )
    const asked = github.requests.length
    expect(await unchangedStart(fixture, { byMode: true })).toEqual({
      answered: feedbackLeftForPerson(fixture.slug, fixture.checkpoint.delivery),
      unchanged: true,
    })
    expect(github.requests.length).toBe(asked)
    expect(await unchangedStart(fixture)).toEqual({ answered: undefined, unchanged: true })
  })
})

test("a stopped feedback run that already committed a round correction is still left for a person by modes", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    fixture.checkpoint.delivery.round = { kept: fixture.checkpoint.delivery.head }
    fixture.checkpoint.delivery.feedbackStopped = true
    await stopRun(fixture)
    expect(isFeedbackRun(fixture.checkpoint)).toBe(true)
    const asked = github.requests.length
    expect(await unchangedStart(fixture, { byMode: true })).toEqual({
      answered: feedbackLeftForPerson(fixture.slug, fixture.checkpoint.delivery),
      unchanged: true,
    })
    expect(github.requests.length).toBe(asked)
  })
})

test("a watch reports a refused look at stopped feedback without changing the run", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    fixture.checkpoint.delivery.feedbackStopped = true
    await stopRun(fixture)
    const token = "wrong-test-token"
    const { answered, unchanged } = await unchangedStart(fixture, {
      byMode: true,
      withoutRound: true,
      token,
    })
    expect(unchanged).toBe(true)
    expect(answered).toStartWith(`refused: could not look at pull request ${fixture.url}: `)
    expect(answered).toEndWith(`plan ${fixture.slug} stays stopped`)
    expect(answered).not.toContain(token)
  })
})

test("a state-only look with no remaining delivery cannot start an implementation", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    await saveCheckpoint(fixture.root, {
      ...fixture.checkpoint,
      delivery: undefined,
      phase: "stopped",
    })
    const asked = github.requests.length
    expect(await unchangedStart(fixture, { byMode: true, withoutRound: true })).toEqual({
      answered: `nothing to run: plan ${fixture.slug} is no longer in review`,
      unchanged: true,
    })
    expect(github.requests.length).toBe(asked)
  })
})

test("stopping a watch look at a stopped request leaves it stopped and asks the forge nothing", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const controller = new AbortController()
    const fixture = await reviewFixture(github, { signal: controller.signal })
    fixture.checkpoint.delivery.feedbackStopped = true
    await stopRun(fixture)
    const asked = github.requests.length
    controller.abort(new Error("stop"))
    const { answered, unchanged } = await unchangedStart(fixture, {
      byMode: true,
      withoutRound: true,
    })
    expect(unchanged).toBe(true)
    expect(answered).toEndWith(`plan ${fixture.slug} stays stopped`)
    expect(github.requests.length).toBe(asked)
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
