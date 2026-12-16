/** Shared outcomes of starting and stopping a saved watch on both hosts. */
import { expect, test } from "bun:test"
import { MAIN_CHAT, PARITY_TEST_TIMEOUT_MS, PLAN_SLUG } from "@makina/claude/test/parityFixtures.ts"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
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
import { OUTCOME_METADATA_KEY } from "@makina/core/sessionActivity.ts"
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
  return { looked: looked.promise, release: release.resolve, workflows: watchWorkflows(api) }
}

function watchWorkflows(api: SessionApi): WatchWorkflows {
  const lifetime = new PluginLifetime()
  const supervision = supervisionOf(lifetime, () => Promise.reject(new Error("unexpected repair")))
  const planning = new Planning(api, supervision.modelExists, noop, { toolCalling: "code-mode" })
  return {
    ...supervision,
    api,
    log: noop,
    planning,
    toolCalling: "code-mode",
    onTaskStage: undefined,
    keepRunLocationLoaded: undefined,
  }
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

function watchStopScenario(makeHost: () => Promise<Hosted>): void {
  test(
    "stopping the watch cancels a pending poll notice and still reports the final outcome",
    async () => {
      const host = await makeHost()
      const { root } = host
      const record = {
        root,
        sessionId: MAIN_CHAT,
        startedAt: Date.now(),
        history: { [PLAN_SLUG]: null },
      }
      await writeWatchRecord(root, record)
      const pending = Promise.withResolvers<AbortSignal | undefined>()
      const release = Promise.withResolvers<void>()
      const outcomes: string[] = []
      const workflows = watchWorkflows({
        ...host.api,
        synthetic: (input, options) => {
          if (input.description?.includes("it looks again every")) {
            pending.resolve(options?.signal)
            return release.promise
          }
          if (input.metadata?.[OUTCOME_METADATA_KEY] === true && !options?.signal?.aborted) {
            outcomes.push(input.description ?? "")
          }
          return host.api.synthetic?.(input, options) ?? Promise.resolve()
        },
      })
      const { lifetime, planning } = workflows
      try {
        await within(resumeWatchAtLoad(workflows, root), "watch resume", STEP_WAIT_MS)
        const signal = await within(pending.promise, "the watch's poll notice", STEP_WAIT_MS)
        const { notice } = await stopSavedWatch(workflows, record)
        expect(notice).toStartWith("Stop requested for the watch")
        await within(lifetime.settled(), "watch stop while its poll notice is pending")
        expect(signal?.aborted).toBe(true)
        expect(outcomes).toEqual([expect.stringContaining("stopped after 1 plan attempted")])
        expect(await readWatchRecord(root)).toBeUndefined()
        expect(await watchIsLive(root)).toBe(false)
        expect(await loadCheckpoint(root, PLAN_SLUG)).toBeUndefined()
      } finally {
        release.resolve()
        lifetime.end()
        await lifetime.settled()
        await planning.dispose()
      }
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

function watchResumeScenarios(makeHost: () => Promise<Hosted>): void {
  watchStopScenario(makeHost)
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
