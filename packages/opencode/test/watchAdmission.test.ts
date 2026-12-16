import { afterEach, expect, test } from "bun:test"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { stopRequestReason } from "@makina/core/checkpointStop.ts"
import { planStart } from "@makina/core/modeRuns.ts"
import { dependencies, supervisionOf } from "@makina/core/test/pluginSelfRepairFixture.ts"
import { required } from "@makina/core/test/required.ts"
import { pollUntil, within } from "@makina/core/test/timing.ts"
import { RESULT_SLUG } from "./commandSessions.ts"
import { cleanUpCommandFixtures, repository, root } from "./pluginImplementationHarness.ts"
import {
  startWatch,
  stopWatch,
  unloadWatch,
  WATCH_POLLS,
  WATCH_SESSION,
  watchRecord,
} from "./watchHarness.ts"

afterEach(cleanUpCommandFixtures)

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
