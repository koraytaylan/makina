/** A watch's startup on each host when its saved record changes during the conversation lookup. */
import { expect, test } from "bun:test"
import { MAIN_CHAT, PARITY_TEST_TIMEOUT_MS, PLAN_SLUG } from "@makina/claude/test/parityFixtures.ts"
import { WATCH_STOP_ARGUMENT } from "@makina/core/commandText.ts"
import {
  readWatchRecord,
  type WatchRecord,
  watchIsLive,
  writeWatchRecord,
} from "@makina/core/modeControl.ts"
import { noop } from "@makina/core/noop.ts"
import { Planning } from "@makina/core/planning.ts"
import { PluginLifetime } from "@makina/core/pluginLifetime.ts"
import type { SessionApi } from "@makina/core/sessions.ts"
import { supervisionOf } from "@makina/core/test/pluginSelfRepairFixture.ts"
import { STEP_WAIT_MS, within } from "@makina/core/test/timing.ts"
import type { WatchWorkflows } from "@makina/core/watch.ts"
import { watchCommand } from "@makina/core/watchCommand.ts"
import { resumeWatchAtLoad } from "@makina/core/watchResume.ts"
import type { Hosted } from "./parityHosts.ts"

/** Pause the host's lookup after the load has observed the saved watch. */
function stalledLookup(host: Hosted) {
  const looked = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const api: SessionApi = {
    ...host.api,
    get: async (input, options) => {
      looked.resolve()
      await within(release.promise, "watch conversation lookup")
      return host.api.get(input, options)
    },
  }
  const lifetime = new PluginLifetime()
  const supervision = supervisionOf(lifetime, () => Promise.reject(new Error("unexpected repair")))
  const planning = new Planning(api, supervision.modelExists, noop, { toolCalling: "code-mode" })
  const workflows: WatchWorkflows = {
    ...supervision,
    api,
    log: noop,
    planning,
    toolCalling: "code-mode",
    onTaskStage: undefined,
    keepRunLocationLoaded: undefined,
  }
  return { looked: looked.promise, release: release.resolve, workflows }
}

async function stopSavedWatch(workflows: WatchWorkflows, { root, sessionId }: WatchRecord) {
  const stop = await watchCommand(workflows, { root, sessionId, argument: WATCH_STOP_ARGUMENT })
  return { expected: undefined, notice: stop.content }
}

async function updateWatchHistory(_workflows: WatchWorkflows, record: WatchRecord) {
  const updated = { ...record, history: { [PLAN_SLUG]: null } }
  await writeWatchRecord(record.root, updated)
  return { expected: updated, notice: undefined }
}

function watchResumeScenarios(makeHost: () => Promise<Hosted>): void {
  test.each([
    {
      change: "stopping a saved watch",
      revise: stopSavedWatch,
      expectedNotice:
        "No watch is running for this repository; the watch that would have resumed at the next plugin load is turned off and will not resume.",
    },
    {
      change: "updating the saved watch's attempts",
      revise: updateWatchHistory,
      expectedNotice: undefined,
    },
  ])(
    "$change during the startup lookup prevents a stale resume",
    async ({ revise, expectedNotice }) => {
      const host = await makeHost()
      const { root } = host
      const record = { root, sessionId: MAIN_CHAT, startedAt: Date.now() }
      await writeWatchRecord(root, record)
      const { looked, release, workflows } = stalledLookup(host)
      const { lifetime, planning } = workflows
      const resume = lifetime.hold(resumeWatchAtLoad(workflows, root))
      try {
        await within(looked, "startup to look up the saved watch's conversation", STEP_WAIT_MS)
        const { expected, notice } = await revise(workflows, record)
        expect(notice).toEqual(expectedNotice)
        release()
        await within(resume, "startup watch resume", STEP_WAIT_MS)
        expect(await readWatchRecord(root)).toEqual(expected)
        expect(await watchIsLive(root)).toBe(false)
        expect(host.calls.notices).toBe(0)
      } finally {
        release()
        lifetime.end()
        await lifetime.settled()
        await planning.dispose()
      }
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

export { watchResumeScenarios }
