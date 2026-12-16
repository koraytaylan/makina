import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test"
import { MAX_TRACKER_RETRY_MS } from "../src/backoff.ts"
import { writeFactoryConfigText } from "../src/config.ts"
import { SESSION_ID_FIELD } from "../src/externalKeys.ts"
import { startImplementationRun } from "../src/pluginImplementTool.ts"
import { watchStep } from "../src/watchPass.ts"
import {
  REPOSITORY,
  reviewFixture,
  savedRun,
  stopRun,
  TOKEN,
  TOKEN_VARIABLE,
} from "./deliverySettleFixtures.ts"
import { withEnv } from "./env.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { deliveryLines, githubLines } from "./factoryDeliveryFixture.ts"
import { type FakeGithub, withFakeGithub } from "./fakeGithub.ts"
import { DELIVERY, inReview, plan, saved } from "./nowViewFixture.ts"
import { POLL_INTERVAL_MS, watchSessionFixture } from "./watchSessionFixture.ts"

const scratch = scratchDirectories("makina-watch-requests-")
const spies: Array<{ mockRestore: () => void }> = []

afterEach(() => {
  setSystemTime()
  while (spies.length > 0) {
    spies.pop()?.mockRestore()
  }
})

test("watchStep polls unclosed feedbackStopped plans with withoutRound=true in followRequests", async () => {
  const root = await scratch()
  await initTestRepository(root)
  const dashboard = await import("../src/dashboard.ts")
  const slug = "0001-fb"
  const checkpoint = saved(slug, {
    phase: "stopped",
    delivery: { ...DELIVERY, feedbackStopped: true },
  })
  spies.push(
    spyOn(dashboard, "loadDashboardPlans").mockResolvedValue([
      plan(slug, { execution: "stopped", checkpoint }),
    ]),
  )
  const watch = watchSessionFixture(root)
  const start = spyOn(watch.ports, "start").mockResolvedValue({
    result: { content: "still open" },
    settled: Promise.resolve("unfinished"),
  })
  await watchStep(watch)
  expect(
    start.mock.calls.map(([target, , withoutRound]) => ({ slug: target, withoutRound })),
  ).toEqual([{ slug, withoutRound: true }])
})

async function stoppedWatch(github: FakeGithub) {
  const fixture = await reviewFixture(github)
  fixture.checkpoint.delivery.feedbackStopped = true
  await stopRun(fixture)
  const { root, slug, deps } = fixture
  const checkpoint = await savedRun(fixture)
  const dashboard = await import("../src/dashboard.ts")
  const ready = ["0002-next", "0003-more"]
  spies.push(
    spyOn(dashboard, "loadDashboardPlans").mockResolvedValue([
      plan(slug, { execution: "stopped", checkpoint }),
      ...ready.map((next) => plan(next)),
    ]),
  )
  const session = watchSessionFixture(root)
  const started: string[] = []
  const watch = {
    ...session,
    mode: {
      ...session,
      stop: session.control.signal,
      start: (target: string) => {
        started.push(target)
        return Promise.resolve({
          result: { content: "started", started: true as const },
          settled: Promise.resolve("unfinished" as const),
        })
      },
    },
  }
  const notices = spyOn(watch.notify, "notice")
  const looks = spyOn(watch.ports, "start").mockImplementation((_target, signal, withoutRound) =>
    startImplementationRun(
      { lifetime: session.lifetime } as never,
      deps,
      { [SESSION_ID_FIELD]: session.sessionId, signal },
      { byMode: true, withoutRound },
    ),
  )
  return { fixture, checkpoint, watch, looks, notices, started, ready }
}

test("a failed stopped-feedback lookup waits while other plans start, doubles its delay and clears on success", async () => {
  await withFakeGithub({ repository: REPOSITORY, token: TOKEN }, async (github) => {
    const { fixture, checkpoint, watch, looks, notices, started, ready } =
      await stoppedWatch(github)
    const { slug } = fixture
    const start = Date.now()
    const retry = start + POLL_INTERVAL_MS
    const next = retry + 2 * POLL_INTERVAL_MS
    setSystemTime(start)
    await withEnv({ [TOKEN_VARIABLE]: "wrong-test-token" }, async () => {
      expect(await watchStep(watch)).toEqual({ kind: "next" })
      setSystemTime(retry - 1)
      expect(await watchStep(watch)).toEqual({ kind: "next" })
      expect(started).toEqual(ready)
      expect(looks).toHaveBeenCalledTimes(1)
      setSystemTime(retry)
      await watchStep(watch)
      expect(looks).toHaveBeenCalledTimes(2)
      setSystemTime(next - 1)
      await watchStep(watch)
      expect(looks).toHaveBeenCalledTimes(2)
    })
    const failures = notices.mock.calls.filter(([text]) => text.includes("could not look at"))
    expect(failures).toHaveLength(1)
    expect(failures[0]?.[0]).toContain(`plan ${slug} stays stopped`)
    expect(await savedRun(fixture)).toEqual(checkpoint)
    setSystemTime(next)
    await withEnv({ [TOKEN_VARIABLE]: TOKEN }, async () => {
      await watchStep(watch)
      await watchStep(watch)
    })
    const expectedLooks = 4
    expect(looks).toHaveBeenCalledTimes(expectedLooks)
    expect(started).toEqual(ready)
    expect(await savedRun(fixture)).toEqual(checkpoint)
  })
})

test.each([true, false])(
  "a failed lookup in review keeps the framed refusal and marks the failure for withoutRound %p",
  async (withoutRound) => {
    await withFakeGithub({ repository: REPOSITORY, token: TOKEN }, async (github) => {
      const fixture = await reviewFixture(github)
      const checkpoint = await savedRun(fixture)
      const watch = watchSessionFixture(fixture.root)
      const answer = await withEnv({ [TOKEN_VARIABLE]: "wrong-test-token" }, () =>
        startImplementationRun(
          { lifetime: watch.lifetime } as never,
          fixture.deps,
          { [SESSION_ID_FIELD]: watch.sessionId, signal: watch.control.signal },
          { byMode: true, withoutRound },
        ),
      )
      expect(answer.lookFailed).toContain(`could not look at pull request ${fixture.url}`)
      expect(answer.result.content).toStartWith(
        `Makina factory report for ${fixture.deps.plan.relPath}`,
      )
      expect(answer.result.content).toContain(`could not look at pull request ${fixture.url}`)
      expect(answer.result.content).toEndWith(`plan ${fixture.slug} stays in review`)
      expect(await savedRun(fixture)).toEqual(checkpoint)
    })
  },
)

test("a thrown request lookup delays only that request until its delivery changes", async () => {
  const root = await scratch()
  await initTestRepository(root)
  const dashboard = await import("../src/dashboard.ts")
  const first = inReview("0001-first")
  const other = inReview("0002-other")
  const plans = [first, other]
  spies.push(spyOn(dashboard, "loadDashboardPlans").mockResolvedValue(plans))
  const watch = watchSessionFixture(root)
  const looks: string[] = []
  spyOn(watch.ports, "start").mockImplementation((slug) => {
    looks.push(slug)
    if (slug === first.slug) {
      throw new Error("forge unavailable")
    }
    return Promise.resolve({
      result: { content: "still open" },
      settled: Promise.resolve("unfinished"),
    })
  })
  const notices = spyOn(watch.notify, "notice")
  setSystemTime(Date.now())
  await watchStep(watch)
  await watchStep(watch)
  expect(looks).toEqual([first.slug, other.slug, other.slug])
  expect(notices).toHaveBeenCalledWith(
    expect.stringContaining(`${first.slug}: forge unavailable`),
    watch.control.signal,
  )
  plans[0] = inReview(first.slug, {
    checkpoint: saved(first.slug, { phase: "review", delivery: { ...DELIVERY, rounds: 1 } }),
  })
  await watchStep(watch)
  expect(looks.slice(-2)).toEqual([first.slug, other.slug])
  expect(watch.attempted.size).toBe(0)
})

test.each([MAX_TRACKER_RETRY_MS - POLL_INTERVAL_MS, MAX_TRACKER_RETRY_MS + POLL_INTERVAL_MS])(
  "a delayed request in review holds its place and retries within the cap or a longer poll of %i ms",
  async (poll) => {
    const root = await scratch()
    await initTestRepository(root)
    await writeFactoryConfigText(
      root,
      [...githubLines("http://127.0.0.1:9"), ...deliveryLines()].join("\n"),
    )
    const dashboard = await import("../src/dashboard.ts")
    const review = inReview("0001-held")
    spies.push(
      spyOn(dashboard, "loadDashboardPlans").mockResolvedValue([review, plan("0002-next")]),
    )
    const watch = watchSessionFixture(root)
    spyOn(watch.ports, "pollMs").mockReturnValue(poll)
    const looks = spyOn(watch.ports, "start").mockResolvedValue({
      lookFailed: "lookup failed",
      result: { content: "lookup failed" },
      settled: Promise.resolve("unfinished"),
    })
    const start = Date.now()
    const retry = start + poll
    const next = retry + Math.max(poll, MAX_TRACKER_RETRY_MS)
    const heldAt = async (time: number, retryAt: number) => {
      setSystemTime(time)
      expect(await watchStep(watch)).toMatchObject({
        kind: "wait",
        reason: expect.stringContaining("lookup failed"),
        keyed: expect.stringContaining(`could not look at the request of ${review.slug}`),
        retryAt,
      })
    }
    await heldAt(start, retry)
    await heldAt(retry - 1, retry)
    expect(looks).toHaveBeenCalledTimes(1)
    await heldAt(retry, next)
    await heldAt(next - 1, next)
    expect(looks).toHaveBeenCalledTimes(2)
    await heldAt(next, next + Math.max(poll, MAX_TRACKER_RETRY_MS))
    const totalLooks = 3
    expect(looks).toHaveBeenCalledTimes(totalLooks)
    expect(watch.attempted.size).toBe(0)
  },
)
