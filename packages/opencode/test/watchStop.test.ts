/**
 * The watch ends at once from every state: waiting, planning an item, or with a run on, whose stop
 * marker it writes under its own name unless the run already has one. A stop turns the watch off;
 * a plugin unload keeps it on for the next load and stops nothing the person did not stop.
 */
import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test"
import { acquireLock } from "@makina/core/checkpointLock.ts"
import { requestStop, stopRequestReason } from "@makina/core/checkpointStop.ts"
import type { IntakeStep } from "@makina/core/intakeTypes.ts"
import { requestWatchStop } from "@makina/core/modeControl.ts"
import type { RunEnding } from "@makina/core/pluginContract.ts"
import { pollUntil, settled } from "@makina/core/test/timing.ts"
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
  HOLD_MS,
  heldRun,
  REQUEST_URL,
  refusedStart,
  SHORT_POLL_MS,
  startedRun,
  startWatch,
  stopWatch,
  unloadWatch,
  WATCH_POLLS,
  WATCH_SESSION,
  watchRecord,
} from "./watchHarness.ts"

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
afterEach(cleanUpCommandFixtures)

const URL = REQUEST_URL
/** Passes a test lets look at the request in review. */
const REVIEW_PASSES = 3
/** Settings that deliver a finished plan as a pull request. */
const DELIVERY_SETTINGS = `${PASSING_PROOF_SETTINGS}\n[github]\ntoken_env = "GITHUB_TOKEN"\n\n[delivery]\nkind = "pull_request"\nforge = "github"\n`
/** The answer `/makina-implement <plan>` gives for a request still open. */
const OPEN_REQUEST = `nothing to run: plan ${RESULT_SLUG} is in review; ${URL} is open`

test("a stop while a run is on writes the run's marker as the watch's and ends once the run settled", async () => {
  await repository()
  const run = heldRun()
  const probe = await startWatch({ start: run.start })
  expect(await pollUntil(run.locked, WATCH_POLLS)).toBe(true)
  await requestWatchStop(root)
  const marked = async () => (await stopRequestReason(root, RESULT_SLUG)) !== undefined
  expect(await pollUntil(marked, WATCH_POLLS)).toBe(true)
  expect(await stopRequestReason(root, RESULT_SLUG)).toBe("stop requested from /makina-watch stop")
  expect(await settled(probe.lifetime.settled(), HOLD_MS)).toBe(false)
  run.ending.resolve("unfinished")
  await probe.lifetime.settled()
  expect(probe.outcomes).toEqual([
    `Makina watch stopped after 1 plan attempted; it will not resume. When stopped: running ${RESULT_SLUG}. /makina-watch starts it again.`,
  ])
  expect(probe.sourceReads).toBe(0)
  expect(await watchRecord()).toBeUndefined()
})

test("a stop leaves the marker a run already has, which names the run's real cause", async () => {
  await repository()
  const run = heldRun()
  const probe = await startWatch({
    start: async () => {
      const started = await run.start()
      await requestStop(root, RESULT_SLUG, "dashboard")
      return started
    },
  })
  expect(await pollUntil(run.locked, WATCH_POLLS)).toBe(true)
  await requestWatchStop(root)
  expect(await settled(probe.lifetime.settled(), HOLD_MS)).toBe(false)
  expect(await stopRequestReason(root, RESULT_SLUG)).toBe("stop requested from the dashboard")
  run.ending.resolve("unfinished")
  await probe.lifetime.settled()
  expect(probe.outcomes).toHaveLength(1)
})

test("an unload with a run on writes no marker and keeps the watch on for the next load", async () => {
  await repository()
  const run = heldRun()
  const probe = await startWatch({ start: run.start })
  expect(await pollUntil(run.locked, WATCH_POLLS)).toBe(true)
  probe.lifetime.end()
  expect(await settled(probe.lifetime.settled(), HOLD_MS)).toBe(false)
  expect(await stopRequestReason(root, RESULT_SLUG)).toBeUndefined()
  run.ending.resolve("unfinished")
  expect(await unloadWatch(probe)).toBe(
    `Makina watch was interrupted by a host plugin reload; the next load resumes it in this conversation. When interrupted: running ${RESULT_SLUG}.`,
  )
  const saved = await watchRecord()
  expect(saved).toEqual({
    root,
    sessionId: WATCH_SESSION,
    startedAt: expect.any(Number),
    history: { [RESULT_SLUG]: null },
  })
  const resumed = await startWatch({}, { history: saved?.history })
  expect(await pollUntil(() => resumed.waits > 0, WATCH_POLLS)).toBe(true)
  expect(resumed.notices).toContainEqual(expect.stringContaining(`already tried ${RESULT_SLUG}`))
  await stopWatch(resumed)
  expect(resumed.starts).toEqual([])
  const fresh = await startWatch()
  expect(await pollUntil(() => fresh.starts.length > 0, WATCH_POLLS)).toBe(true)
  await stopWatch(fresh)
  expect(fresh.starts).toEqual([RESULT_SLUG])
})

test("a stop while an item is planned reaches intake at once and starts nothing after it", async () => {
  await repository()
  const signals: AbortSignal[] = []
  const probe = await startWatch({
    start: () => refusedStart("refused: not this time"),
    source: () => Promise.resolve(fakeSource()),
    intake: (inputs) => {
      signals.push(inputs.signal)
      return new Promise<IntakeStep>((resolve) => {
        inputs.signal.addEventListener("abort", () => resolve({ kind: "idle" }), { once: true })
      })
    },
  })
  expect(await pollUntil(() => signals.length === 1, WATCH_POLLS)).toBe(true)
  expect(await stopWatch(probe)).toBe(
    "Makina watch stopped after 1 plan attempted; it will not resume. When stopped: taking work from GitHub. /makina-watch starts it again.",
  )
  expect(signals[0]?.aborted).toBe(true)
  expect(probe.intakes).toHaveLength(1)
  expect(probe.starts).toEqual([RESULT_SLUG])
})

/** Puts the fixture plan's saved run in review, its request awaiting a merge. */
function reviewRun(): Promise<void> {
  return deliveredRun("review")
}

/** A start that answers an open request for the plan in review. */
function openRequest() {
  return Promise.resolve({
    result: { content: OPEN_REQUEST },
    settled: Promise.resolve<RunEnding>("unfinished"),
  })
}

test("a request in review is looked at on every pass and its unchanged answer said once", async () => {
  await repository()
  await reviewRun()
  const probe = await startWatch({ start: openRequest, pollMs: () => SHORT_POLL_MS })
  expect(await pollUntil(() => probe.starts.length >= REVIEW_PASSES, WATCH_POLLS)).toBe(true)
  await stopWatch(probe)
  expect(new Set(probe.starts)).toEqual(new Set([RESULT_SLUG]))
  expect(probe.notices.filter((text) => text === OPEN_REQUEST)).toHaveLength(1)
  // Without request delivery, an open request holds nothing back: the pass goes on to its source.
  expect(probe.sourceReads).toBeGreaterThan(0)
})

test("with request delivery, the watch waits on an unchanged review with one plan scan", async () => {
  await repository(DELIVERY_SETTINGS)
  await reviewRun()
  const lists = spyOn(await import("@makina/core/dashboard.ts"), "loadDashboardPlans")
  const probe = await startWatch({ start: openRequest })
  try {
    const wait = `Makina watch: waiting for the merge of ${URL} (${RESULT_SLUG}): with request delivery one plan is in flight at a time; it looks again every 60 s.`
    expect(await pollUntil(() => probe.notices.includes(wait), WATCH_POLLS)).toBe(true)
    expect(await pollUntil(() => probe.waits === 1, WATCH_POLLS)).toBe(true)
    expect(probe.starts).toEqual([RESULT_SLUG])
    expect(probe.sourceReads).toBe(0)
    expect(lists).toHaveBeenCalledTimes(1)
  } finally {
    lists.mockRestore()
    await stopWatch(probe)
  }
})

test("with request delivery, another plan's live run is a wait that does not spend the plan's one attempt", async () => {
  await repository(DELIVERY_SETTINGS)
  const other = "0002-other"
  const release = await acquireLock(root, other)
  const run = heldRun()
  const probe = await startWatch({ start: run.start, pollMs: () => SHORT_POLL_MS })
  const wait = `Makina watch: ${other} is running; with request delivery one plan is in flight at a time, so ${RESULT_SLUG} starts after ${other} is delivered and its request is merged; it looks again every 60 s.`
  try {
    expect(
      await pollUntil(() => probe.notices.includes(wait), WATCH_POLLS),
      probe.notices.join("\n"),
    ).toBe(true)
    expect(probe.starts).toEqual([])
  } finally {
    await release()
  }
  // The other run ended: the plan is still to be attempted, and the watch starts it.
  expect(await pollUntil(run.locked, WATCH_POLLS)).toBe(true)
  expect(probe.starts).toEqual([RESULT_SLUG])
  run.ending.resolve("landed")
  await stopWatch(probe)
})

test("a run the watch started from a request look is its one attempt of the plan, which it never resumes", async () => {
  await repository()
  await reviewRun()
  const probe = await startWatch({
    // The look answers with a run, as for requested changes, and that run leaves the plan stopped.
    start: async () => {
      await deliveredRun("stopped")
      return startedRun("started the feedback round", Promise.resolve("unfinished"))
    },
  })
  const idle =
    "Makina watch: 0001-result is stopped and needs your decision. Run /makina-implement 0001-result to continue; it looks again every 60 s."
  expect(await pollUntil(() => probe.notices.includes(idle), WATCH_POLLS)).toBe(true)
  expect(await pollUntil(() => probe.waits === 1, WATCH_POLLS)).toBe(true)
  // The stopped plan is offered for a resume, yet it stays for a person.
  expect(probe.starts).toEqual([RESULT_SLUG])
  expect(await stopWatch(probe)).toBe(
    "Makina watch stopped after 1 plan attempted; it will not resume. When stopped: 0001-result is stopped and needs your decision. Run /makina-implement 0001-result to continue. /makina-watch starts it again.",
  )
})

test("a plan whose request the watch's own look found closed is left for a person and never delivered again", async () => {
  await repository(DELIVERY_SETTINGS)
  await reviewRun()
  const probe = await startWatch({
    // The look finds the request closed without a merge: it saves the run stopped, its record
    // saying so, and starts none.
    start: async () => {
      await deliveredRun("stopped", 0, RESULT_SLUG, true)
      return {
        result: { content: `stopped: ${URL} was closed without a merge` },
        settled: Promise.resolve<RunEnding>("unfinished"),
      }
    },
  })
  const idle =
    "Makina watch: 0001-result is stopped and needs your decision. Run /makina-implement 0001-result to continue; it looks again every 60 s."
  expect(await pollUntil(() => probe.notices.includes(idle), WATCH_POLLS)).toBe(true)
  expect(await pollUntil(() => probe.waits === 1, WATCH_POLLS)).toBe(true)
  expect(probe.starts).toEqual([RESULT_SLUG])
  expect(await stopWatch(probe)).toBe(
    "Makina watch stopped after 1 plan attempted; it will not resume. When stopped: 0001-result is stopped and needs your decision. Run /makina-implement 0001-result to continue. /makina-watch starts it again.",
  )
})

test("a run for a request that ended without answering it is not started again, while the request is still followed", async () => {
  await repository()
  await reviewRun()
  const lookOnly: (boolean | undefined)[] = []
  const probe = await startWatch({
    pollMs: () => SHORT_POLL_MS,
    start: (...given) => {
      lookOnly.push(given[2])
      if (lookOnly.length === 1) {
        // The feedback round a person stopped: its run ends and the delivery record is as it was.
        return startedRun("started the feedback round", Promise.resolve("unfinished"))
      }
      return openRequest()
    },
  })
  expect(await pollUntil(() => probe.starts.length >= REVIEW_PASSES, WATCH_POLLS)).toBe(true)
  expect(lookOnly.slice(0, REVIEW_PASSES)).toEqual([false, true, true])
  await unloadWatch(probe)
  const saved = await watchRecord()
  const resumed = await startWatch(
    {
      pollMs: () => SHORT_POLL_MS,
      start: (...given) => {
        lookOnly.push(given[2])
        return openRequest()
      },
    },
    { history: saved?.history },
  )
  expect(await pollUntil(() => resumed.waits > 0, WATCH_POLLS)).toBe(true)
  expect(lookOnly.at(-1)).toBe(true)
  // A person ran the round: the record changed, so requested changes start a run again.
  await deliveredRun("review", 1)
  expect(await pollUntil(() => lookOnly.lastIndexOf(false) > 0, WATCH_POLLS)).toBe(true)
  await stopWatch(resumed)
  const notice = `Makina watch: the run it started for the request of ${RESULT_SLUG} ended without answering it, so the watch starts no other for it and only follows the request; /makina-implement ${RESULT_SLUG} runs the feedback round.`
  expect(probe.notices.filter((text) => text === notice)).toHaveLength(1)
})

test("a provider halt during feedback ends the watch before intake", async () => {
  await repository()
  await reviewRun()
  const probe = await startWatch({ start: () => startedRun("feedback", Promise.resolve("halted")) })
  try {
    expect(await pollUntil(() => probe.outcomes.length > 0 || probe.waits > 0, WATCH_POLLS)).toBe(
      true,
    )
    expect(probe.outcomes[0]).toContain("provider rejected")
    expect(probe.sourceReads).toBe(0)
  } finally {
    await unloadWatch(probe)
  }
})
