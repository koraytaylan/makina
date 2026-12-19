/**
 * The watch as a view reads it from disk: off, resumable, running with what it does now, last did and
 * when it looks next, unverifiable or unreadable, and none of it left behind when the watch ends.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import { HttpRequestError } from "@makina/core/httpRequestError.ts"
import { watchRecordPath, writeWatchRecord } from "@makina/core/modeControl.ts"
import { loadNowView } from "@makina/core/nowViewLoad.ts"
import { repositoryIdentity } from "@makina/core/stateHome.ts"
import { TOO_MANY_REQUESTS } from "@makina/core/test/httpServer.ts"
import { plantUnverifiableWatch } from "@makina/core/test/modeControlFixtures.ts"
import { labelsOf, plan, section } from "@makina/core/test/nowViewFixture.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import { readWatchActivity } from "@makina/core/watchActivityRecord.ts"
import { watchStatusText } from "@makina/core/watchStatus.ts"
import { type WatchView, watchView } from "@makina/core/watchView.ts"
import { RESULT_SLUG } from "./commandSessions.ts"
import {
  cleanUpCommandFixtures,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  PASSING_PROOF_SETTINGS,
  repository,
  root,
} from "./pluginImplementationHarness.ts"
import {
  deliveredRun,
  fakeSource,
  ITEM,
  REQUEST_URL,
  refusedStart,
  SHORT_POLL_MS,
  STARTED_AT,
  said,
  startWatch,
  stopWatch,
  trackerSettings,
  unloadWatch,
  WATCH_POLLS,
  WATCH_SESSION,
} from "./watchHarness.ts"

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
afterEach(cleanUpCommandFixtures)

/** The idle wait of a watch whose source is the plan records and that has no plan left. */
const IDLE = "nothing to do: no plan is waiting to be implemented"
/** A poll interval no test outlasts. */
const LONG_POLL_MS = 600_000
const DELIVERY_SETTINGS = `${PASSING_PROOF_SETTINGS}\n[github]\ntoken_env = "GITHUB_TOKEN"\n\n[delivery]\nkind = "pull_request"\nforge = "github"\n`

/** Polls until the view of the watch is `on` with a step it does now (or the expected step). */
function onView(expectedNow?: string): Promise<WatchView> {
  let latest: WatchView = { kind: "off" }
  return pollUntil(async () => {
    latest = await watchView(root)
    if (latest.kind !== "on") {
      return false
    }
    if (expectedNow !== undefined) {
      return latest.now === expectedNow
    }
    return latest.now !== undefined
  }, WATCH_POLLS).then(() => latest)
}

test("a watch that waits is seen on, with its start, what it does, what it last did and when it looks again", async () => {
  await repository()
  expect(await watchView(root)).toEqual({ kind: "off" })
  const before = Date.now()
  const probe = await startWatch()
  expect(await said(probe, `Makina watch: ${IDLE}; it looks again every 60 s.`)).toBe(true)
  const view = await onView(IDLE)
  expect(view).toMatchObject({ kind: "on", since: STARTED_AT, now: IDLE })
  const { nextLookAt, last } = view as Extract<WatchView, { kind: "on" }>
  expect(last).toBe(`ran ${RESULT_SLUG}`)
  expect(nextLookAt).toBeGreaterThan(before + LONG_POLL_MS / 2)
  await stopWatch(probe)
})

test("a rate-limited tracker shows its retry deadline and skips intake on intervening polls", async () => {
  await repository()
  const retryAt = Date.now() + LONG_POLL_MS
  const probe = await startWatch({
    source: () => Promise.resolve(fakeSource()),
    pollMs: () => SHORT_POLL_MS,
    intake: () =>
      Promise.reject(
        new HttpRequestError("GitHub", "status", "slow down", {
          status: TOO_MANY_REQUESTS,
          retryAt,
        }),
      ),
  })
  try {
    const polls = 4
    expect(await pollUntil(() => Promise.resolve(probe.waits >= polls), WATCH_POLLS)).toBe(true)
    expect(probe.intakes).toHaveLength(1)
    expect(await onView("could not take work from GitHub: slow down")).toMatchObject({
      nextLookAt: retryAt,
    })
    expect(probe.notices.filter((text) => text.includes("slow down"))).toHaveLength(1)
  } finally {
    await stopWatch(probe)
  }
})

test("a failed request lookup shows its cause and retry time in the view and person status", async () => {
  await repository(DELIVERY_SETTINGS)
  await deliveredRun("review")
  const cause = "the forge asked us to wait"
  const reason = `could not look at pull request ${REQUEST_URL}: ${cause}; plan ${RESULT_SLUG} stays in review`
  const retryAt = Date.now() + LONG_POLL_MS * 2
  const probe = await startWatch({
    start: () =>
      Promise.resolve({
        retryAt,
        lookFailed: `refused: ${reason}`,
        result: { content: "the framed refusal" },
        settled: Promise.resolve("unfinished"),
      }),
  })
  const view = await onView(reason)
  expect(view.kind).toBe("on")
  if (view.kind !== "on") {
    throw new Error("the watch turned off")
  }
  expect(view.last).toBe(reason)
  expect(view.nextLookAt).toBe(retryAt)
  const status = await watchStatusText(root, WATCH_SESSION)
  expect(status).toContain(`Now: ${reason}.`)
  expect(status).toContain(`Next look: ${new Date(view.nextLookAt ?? Number.NaN).toISOString()}.`)
  const model = await watchStatusText(root, WATCH_SESSION, "model")
  expect(model).toContain(`Now: could not look at the request of ${RESULT_SLUG}.`)
  expect(model).not.toContain(cause)
  expect(probe.notices).toEqual([`Makina watch: ${reason}`])
  await stopWatch(probe)
})

test("the view of the watch is off again once it stopped, and nothing of its steps is kept", async () => {
  await repository()
  const probe = await startWatch()
  await onView()
  await stopWatch(probe)
  expect(await watchView(root)).toEqual({ kind: "off" })
  expect(await readWatchActivity(root, undefined)).toBeUndefined()
})

test("a watch scoped to one item names it in the view", async () => {
  await repository()
  await trackerSettings()
  const probe = await startWatch(
    {
      source: () => Promise.resolve(fakeSource()),
      intake: () =>
        Promise.resolve({
          kind: "in-progress",
          item: ITEM,
          plans: [RESULT_SLUG],
          cause: "the tracker could not be reached",
        }),
    },
    { item: ITEM.key, tracker: fakeSource().target.tracker },
  )
  expect(await onView()).toMatchObject({ kind: "on", item: ITEM.key })
  await stopWatch(probe)
})

test("a watch leaves a refused start out of Up next but offers a manual start, including after unload", async () => {
  await repository()
  const probe = await startWatch({ start: () => refusedStart("refused: the plan is not ready") })
  const read = () => loadNowView(root, { plans: [plan(RESULT_SLUG), plan("0002-next")] })
  try {
    expect(await pollUntil(() => probe.waits > 0, WATCH_POLLS)).toBe(true)
    const live = await read()
    expect(labelsOf(live, "next")).toEqual(["Plan 0002-next"])
    const manual = section(live, "manual-start")
    expect(manual?.kind === "rows" && manual.rows[0]?.actions).toMatchObject([
      { kind: "start", plan: RESULT_SLUG },
    ])
  } finally {
    await unloadWatch(probe)
  }
  const resuming = await read()
  expect(resuming.watch.kind).toBe("resumes")
  expect(labelsOf(resuming, "next")).toEqual(["Plan 0002-next"])
  expect(labelsOf(resuming, "manual-start")).toEqual([`Plan ${RESULT_SLUG}`])
})

test("an unloaded watch leaves its record to resume, and the view says so with no steps", async () => {
  await repository()
  const probe = await startWatch()
  await onView(IDLE)
  await unloadWatch(probe)
  expect(await watchView(root)).toEqual({
    kind: "resumes",
    since: STARTED_AT,
    attempted: [RESULT_SLUG],
  })
})

test("a record without a process is a watch that resumes, with its item when it has one", async () => {
  await repository()
  await writeWatchRecord(root, {
    root,
    sessionId: WATCH_SESSION,
    startedAt: STARTED_AT,
    item: ITEM.key,
    tracker: fakeSource().target.tracker,
  })
  expect(await watchView(root)).toEqual({ kind: "resumes", item: ITEM.key, since: STARTED_AT })
})

test("a lock that cannot be verified is said as such and never as a watch that runs", async () => {
  await repository()
  const text = await plantUnverifiableWatch(root)
  const view = await watchView(root)
  expect(view.kind).toBe("unverified")
  expect(text).toContain((view as Extract<WatchView, { kind: "unverified" }>).cause)
})

test("a damaged record is unreadable with its cause, not an off watch", async () => {
  await repository()
  const path = watchRecordPath(await repositoryIdentity(root))
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, "{")
  const view = await watchView(root)
  expect(view.kind).toBe("unreadable")
  expect((view as Extract<WatchView, { kind: "unreadable" }>).cause).toContain("watch record")
})
