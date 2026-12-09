/**
 * A mode's start of a delivered plan, auto mode's or the watch's: a run whose record says its
 * request's close was seen is left for a person, on the record the start reads and on the one it
 * reads again after its look at the request.
 */
import { expect, test } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { CHECKPOINT_FILE, slugDir } from "../src/checkpoint.ts"
import type { FactoryDeps } from "../src/factoryTypes.ts"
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
