import { afterEach, expect, spyOn, test } from "bun:test"
import { stopRequestReason } from "@makina/core/checkpointStop.ts"
import { requestWatchStop } from "@makina/core/modeControl.ts"
import type { RunEnding } from "@makina/core/pluginContract.ts"
import { DIGEST_PATTERN } from "@makina/core/sha256.ts"
import { pollUntil, settled, within } from "@makina/core/test/timing.ts"
import { RESULT_SLUG } from "./commandSessions.ts"
import { cleanUpCommandFixtures, repository, root } from "./pluginImplementationHarness.ts"
import {
  deliveredRun,
  HOLD_MS,
  heldRun,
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

afterEach(cleanUpCommandFixtures)

async function failHistoryWrites() {
  const control = await import("@makina/core/modeControl.ts")
  const write = control.writeWatchRecord
  return spyOn(control, "writeWatchRecord").mockImplementation((checkout, record) => {
    if (record.history === undefined) {
      return write(checkout, record)
    }
    return Promise.reject(new Error("history unavailable"))
  })
}

test.each(["plan", "feedback"])(
  "a failed history save keeps stop handling for an admitted %s until it settles",
  async (kind) => {
    await repository()
    if (kind === "feedback") {
      await deliveredRun("review")
    }
    const run = heldRun()
    const writes = await failHistoryWrites()
    const probe = await startWatch({ start: run.start })
    try {
      expect(await pollUntil(() => writes.mock.calls.length > 1, WATCH_POLLS)).toBe(true)
      await requestWatchStop(root)
      expect(
        await pollUntil(
          async () => (await stopRequestReason(root, RESULT_SLUG)) !== undefined,
          WATCH_POLLS,
        ),
      ).toBe(true)
      expect(probe.outcomes).toEqual([])
      run.ending.resolve("unfinished")
      await within(probe.lifetime.settled(), "stop after failed save")
      expect(probe.logs.join("\n")).toContain("history unavailable")
      expect(probe.outcomes[0]).toContain("watch stopped")
      expect(probe.notices.join("\n")).not.toContain("could not start")
      expect(await watchRecord()).toBeUndefined()
    } finally {
      run.ending.resolve("unfinished")
      writes.mockRestore()
      await unloadWatch(probe)
    }
  },
)

test("a failed save of a refused start turns off the watch before intake", async () => {
  await repository()
  const writes = await failHistoryWrites()
  const probe = await startWatch({ start: () => refusedStart("invalid contract") })
  try {
    await within(probe.lifetime.settled(), "watch ends on failed save")
    expect(probe.outcomes[0]).toContain("history unavailable")
    expect(probe.starts).toEqual([RESULT_SLUG])
    expect(probe.sourceReads).toBe(0)
    expect(await watchRecord()).toBeUndefined()
  } finally {
    writes.mockRestore()
    await unloadWatch(probe)
  }
})

test("a changed feedback digest is saved before settlement and unchanged polls leave the record alone", async () => {
  await repository()
  await deliveredRun("review")
  const ending = Promise.withResolvers<RunEnding>()
  const reviewPasses = 3
  const writes = spyOn(await import("@makina/core/modeControl.ts"), "writeWatchRecord")
  const probe = await startWatch(
    {
      pollMs: () => SHORT_POLL_MS,
      start: (_slug, _signal, lookOnly) => {
        if (lookOnly) {
          return refusedStart("still open")
        }
        return startedRun("feedback", ending.promise)
      },
    },
    { history: { [RESULT_SLUG]: null } },
  )
  try {
    const saved = async () => typeof (await watchRecord())?.history?.[RESULT_SLUG] === "string"
    expect(await pollUntil(saved, WATCH_POLLS)).toBe(true)
    const first = (await watchRecord())?.history?.[RESULT_SLUG]
    expect(first).toMatch(DIGEST_PATTERN)
    writes.mockClear()
    ending.resolve("unfinished")
    expect(await pollUntil(() => probe.starts.length >= reviewPasses, WATCH_POLLS)).toBe(true)
    expect(writes).not.toHaveBeenCalled()
    await deliveredRun("review", 1)
    const changed = async () => (await watchRecord())?.history?.[RESULT_SLUG] !== first
    expect(await pollUntil(changed, WATCH_POLLS)).toBe(true)
    expect((await watchRecord())?.history?.[RESULT_SLUG]).toMatch(DIGEST_PATTERN)
    expect(writes).toHaveBeenCalledTimes(1)
  } finally {
    ending.resolve("unfinished")
    writes.mockRestore()
    await unloadWatch(probe)
  }
})

test("an admitted run is saved before settlement and an unload keeps the same history without a stop marker", async () => {
  await repository()
  const run = heldRun()
  const probe = await startWatch({ start: run.start })
  try {
    const recorded = async () => (await watchRecord())?.history?.[RESULT_SLUG] === null
    expect(await pollUntil(recorded, WATCH_POLLS)).toBe(true)
    expect(run.locked()).toBe(true)
    probe.lifetime.end()
    expect(await settled(probe.lifetime.settled(), HOLD_MS)).toBe(false)
    expect(await stopRequestReason(root, RESULT_SLUG)).toBeUndefined()
  } finally {
    run.ending.resolve("unfinished")
    await unloadWatch(probe)
  }
  expect(probe.outcomes.at(-1)).toBe(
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
