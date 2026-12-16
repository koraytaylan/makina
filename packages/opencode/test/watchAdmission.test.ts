import { afterEach, expect, test } from "bun:test"
import { loadCheckpoint, saveCheckpoint } from "@makina/core/checkpoint.ts"
import { acquireLock } from "@makina/core/checkpointLock.ts"
import { stopRequestReason } from "@makina/core/checkpointStop.ts"
import { planStart } from "@makina/core/modeRuns.ts"
import { baseCheckpoint } from "@makina/core/test/checkpointFixtures.ts"
import { dependencies, supervisionOf } from "@makina/core/test/pluginSelfRepairFixture.ts"
import { required } from "@makina/core/test/required.ts"
import { pollUntil, within } from "@makina/core/test/timing.ts"
import { RESULT_SLUG } from "./commandSessions.ts"
import { cleanUpCommandFixtures, repository, root } from "./pluginImplementationHarness.ts"
import {
  deliveredRun,
  refusedStart,
  startWatch,
  stopWatch,
  unloadWatch,
  WATCH_POLLS,
  WATCH_SESSION,
  watchRecord,
} from "./watchHarness.ts"

afterEach(cleanUpCommandFixtures)

test("a reload while waiting for an external run keeps the watch from resuming it after it stops", async () => {
  await repository()
  const saved = baseCheckpoint(root, { slug: RESULT_SLUG })
  const release = await acquireLock(root, RESULT_SLUG)
  try {
    await saveCheckpoint(root, { ...saved, phase: "stopping" })
    const probe = await startWatch()
    try {
      expect(await pollUntil(() => probe.waits > 0, WATCH_POLLS)).toBe(true)
      expect(probe.notices.join("\n")).toContain(`${RESULT_SLUG} is stopping`)
      expect(probe.starts).toEqual([])
    } finally {
      await unloadWatch(probe)
    }
    await saveCheckpoint(root, saved)
  } finally {
    await release()
  }
  const { history } = required(await watchRecord(), "saved watch")
  expect(history).toEqual({ [RESULT_SLUG]: null })
  const resumed = await startWatch({}, { history })
  try {
    expect(await pollUntil(() => resumed.waits > 0, WATCH_POLLS)).toBe(true)
    expect(resumed.notices.join("\n")).toContain(
      `${RESULT_SLUG} is stopped and needs your decision`,
    )
    expect(resumed.starts).toEqual([])
  } finally {
    await stopWatch(resumed)
  }
})

test("a start that throws when unloaded before admission leaves the saved watch free to try again", async () => {
  await repository()
  const reached = Promise.withResolvers<void>()
  const proceed = Promise.withResolvers<void>()
  const probe = await startWatch({
    start: async (_slug, signal) => {
      reached.resolve()
      await within(proceed.promise, "unload during admission")
      signal.throwIfAborted()
      return refusedStart("unexpected admission")
    },
  })
  try {
    await within(reached.promise, "watch starts admission")
  } finally {
    probe.lifetime.end()
    proceed.resolve()
    await unloadWatch(probe)
  }
  expect(required(await watchRecord(), "saved watch").history).toBeUndefined()
  expect(probe.notices.join("\n")).not.toContain("could not start")
  expect(await stopRequestReason(root, RESULT_SLUG)).toBeUndefined()
})

test("an unload before admission leaves the watch's plan eligible after reload", async () => {
  await repository()
  const reachedStart = Promise.withResolvers<void>()
  const proceed = Promise.withResolvers<void>()
  const probe = await startWatch({
    start: async (slug, signal) => {
      reachedStart.resolve()
      await within(proceed.promise, "unload before admission")
      const start = planStart(
        {
          ...dependencies(root),
          ...supervisionOf(probe.lifetime, () => Promise.reject(new Error("unexpected repair"))),
          keepRunLocationLoaded: undefined,
          onTaskStage: undefined,
        },
        { root, sessionId: WATCH_SESSION },
      )
      return start(slug, signal)
    },
  })
  try {
    await within(reachedStart.promise, "watch reaches the plan start")
  } finally {
    probe.lifetime.end()
    proceed.resolve()
    await unloadWatch(probe)
  }
  expect(await loadCheckpoint(root, RESULT_SLUG)).toBeUndefined()
  expect(await stopRequestReason(root, RESULT_SLUG)).toBeUndefined()
  const saved = required(await watchRecord(), "the saved watch")
  expect(saved.history).toBeUndefined()
  expect(probe.notices).not.toContainEqual(
    expect.stringContaining(`could not start ${RESULT_SLUG}`),
  )
  const resumed = await startWatch({}, { history: saved.history })
  try {
    expect(await pollUntil(() => resumed.waits > 0, WATCH_POLLS)).toBe(true)
    expect(resumed.starts).toEqual([RESULT_SLUG])
  } finally {
    await stopWatch(resumed)
  }
})

test("unload cancels a pending request lookup without stopping the plan or spending its attempt", async () => {
  await repository()
  await deliveredRun("review")
  const looking = Promise.withResolvers<AbortSignal>()
  const release = Promise.withResolvers<void>()
  const probe = await startWatch({
    start: async (_slug, signal) => {
      looking.resolve(signal)
      signal.addEventListener("abort", () => release.resolve(), { once: true })
      await within(release.promise, "cancel request lookup")
      return refusedStart("lookup cancelled")
    },
  })
  try {
    const signal = await within(looking.promise, "watch reaches request lookup")
    probe.lifetime.end()
    expect(signal.aborted).toBe(true)
    await within(probe.lifetime.settled(), "watch unload")
  } finally {
    release.resolve()
    await unloadWatch(probe)
  }
  expect(await stopRequestReason(root, RESULT_SLUG)).toBeUndefined()
  expect((await loadCheckpoint(root, RESULT_SLUG))?.phase).toBe("review")
  expect(required(await watchRecord(), "saved watch").history).toBeUndefined()
  expect(probe.notices).not.toContain("lookup cancelled")
})
