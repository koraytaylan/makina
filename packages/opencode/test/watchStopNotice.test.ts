import { afterEach, expect, test } from "bun:test"
import { acquireLock } from "@makina/core/checkpointLock.ts"
import { stopRequestReason } from "@makina/core/checkpointStop.ts"
import { requestWatchStop } from "@makina/core/modeControl.ts"
import { pollUntil, within } from "@makina/core/test/timing.ts"
import { RESULT_SLUG } from "./commandSessions.ts"
import { cleanUpCommandFixtures, repository, root } from "./pluginImplementationHarness.ts"
import {
  deliveredRun,
  heldRun,
  startWatch,
  unloadWatch,
  WATCH_POLLS,
  watchRecord,
} from "./watchHarness.ts"

afterEach(cleanUpCommandFixtures)

test("a watch stop during report delivery leaves a newer run of the same plan alone", async () => {
  await repository()
  const run = heldRun()
  const probe = await startWatch({ start: run.start })
  let release: (() => Promise<void>) | undefined
  try {
    const recorded = async () => (await watchRecord())?.history?.[RESULT_SLUG] === null
    expect(await pollUntil(recorded, WATCH_POLLS)).toBe(true)
    await run.release()
    release = await acquireLock(root, RESULT_SLUG)
    await requestWatchStop(root)
    const reason = `wrote no stop marker for ${RESULT_SLUG}`
    const checked = async () =>
      probe.logs.join("\n").includes(reason) ||
      (await stopRequestReason(root, RESULT_SLUG)) !== undefined
    expect(await pollUntil(checked, WATCH_POLLS)).toBe(true)
    expect(await stopRequestReason(root, RESULT_SLUG)).toBeUndefined()
    expect(probe.logs.join("\n")).toContain(`${reason}: the watch no longer owns the run`)
    expect(probe.outcomes).toEqual([])
  } finally {
    run.ending.resolve("unfinished")
    await unloadWatch(probe)
    await release?.()
  }
})

test.each(["feedback", "admission repair", "feedback admission repair"])(
  "a watch stop reaches %s while the watch waits for its notice or settlement",
  async (kind) => {
    const feedback = kind === "feedback"
    await repository()
    if (kind !== "admission repair") {
      await deliveredRun("review")
    }
    const run = heldRun()
    const pending = Promise.withResolvers<void>()
    const notice = Promise.withResolvers<void>()
    const probe = await startWatch(
      {
        start: async () => {
          const started = await run.start()
          if (kind === "feedback admission repair") {
            pending.resolve()
          }
          if (!feedback) {
            return { ...started, result: { content: "repairing admission" } }
          }
          return started
        },
      },
      {},
      async () => {
        if (run.locked()) {
          pending.resolve()
          await notice.promise
        }
      },
    )
    try {
      await within(pending.promise, "watch reaches the start")
      await requestWatchStop(root)
      expect(
        await pollUntil(
          async () => (await stopRequestReason(root, RESULT_SLUG)) !== undefined,
          WATCH_POLLS,
        ),
      ).toBe(true)
      expect(await stopRequestReason(root, RESULT_SLUG)).toBe(
        "stop requested from /makina-watch stop",
      )
    } finally {
      notice.resolve()
      run.ending.resolve("unfinished")
      await unloadWatch(probe)
    }
  },
)
