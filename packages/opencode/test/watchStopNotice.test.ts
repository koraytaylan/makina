import { afterEach, expect, test } from "bun:test"
import { stopRequestReason } from "@makina/core/checkpointStop.ts"
import { requestWatchStop } from "@makina/core/modeControl.ts"
import { pollUntil, within } from "@makina/core/test/timing.ts"
import { RESULT_SLUG } from "./commandSessions.ts"
import { cleanUpCommandFixtures, repository, root } from "./pluginImplementationHarness.ts"
import { deliveredRun, heldRun, startWatch, unloadWatch, WATCH_POLLS } from "./watchHarness.ts"

afterEach(cleanUpCommandFixtures)

test.each(["feedback", "admission repair"])(
  "a watch stop reaches work while its notice is pending for %s",
  async (kind) => {
    const feedback = kind === "feedback"
    await repository()
    if (feedback) {
      await deliveredRun("review")
    }
    const run = heldRun()
    const pending = Promise.withResolvers<void>()
    const notice = Promise.withResolvers<void>()
    const probe = await startWatch(
      {
        start: async () => {
          const started = await run.start()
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
      await within(pending.promise, "start notice")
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
