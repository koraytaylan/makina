/**
 * Auto mode waits for the startup auto-resume pass and for a run already under way instead of
 * starting that plan itself, being refused, and reporting itself finished while the run goes on.
 */

import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { awaitUnderwayRun, underwayPlans } from "../src/autoModeUnderway.ts"
import { backgroundRunKey } from "../src/backgroundRun.ts"
import type { RunEnding } from "../src/pluginContract.ts"
import type { Notifier } from "../src/sessionActivity.ts"
import { trackAutoResumePass, trackRunEnding } from "../src/supervisedRuns.ts"
import {
  cleanUpCommandFixtures,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  repository,
  root,
} from "./pluginImplementationHarness.ts"
import { pollUntil, settled } from "./timing.ts"

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
afterEach(cleanUpCommandFixtures)

const SLUG = "0001-result"

/** A notifier that records its notices. */
function recordingNotifier(): { notify: Notifier; notices: string[] } {
  const notices: string[] = []
  const record = (text: string): Promise<void> => {
    notices.push(text)
    return Promise.resolve()
  }
  return { notify: { report: record, notice: record, progress: record, outcome: record }, notices }
}

/** Polls a background notice may take to arrive. */
const NOTICE_POLLS = { attempts: 200, intervalMs: 10 }
/** Time a wait that should hold is given to settle by mistake. */
const HOLD_MS = 100

test("auto mode waits for the startup pass, then for the repair it adopted, and visits that plan once", async () => {
  await repository()
  const pass = Promise.withResolvers<void>()
  trackAutoResumePass(pass.promise)
  const { notify, notices } = recordingNotifier()
  const visited = new Set<string>()
  const waited = awaitUnderwayRun(() => undefined, root, notify, visited)
  expect(await settled(waited, HOLD_MS)).toBe(false)
  expect(notices).toEqual(["Auto mode: waiting for the check of interrupted runs to finish."])
  // The pass adopts the failed run for automatic repair before it settles.
  const repair = Promise.withResolvers<RunEnding>()
  trackRunEnding(backgroundRunKey(root, SLUG), repair.promise)
  pass.resolve()
  const announced = `Makina auto mode: ${SLUG} is already under way; waiting for it to settle.`
  expect(await pollUntil(() => notices.includes(announced), NOTICE_POLLS)).toBe(true)
  expect(await settled(waited, HOLD_MS)).toBe(false)
  repair.resolve("unfinished")
  expect(await waited).toEqual({ slug: SLUG, ending: "unfinished" })
  expect(visited.has(SLUG)).toBe(true)
  expect(await awaitUnderwayRun(() => undefined, root, notify, visited)).toBeUndefined()
})

test("a settled run is no longer under way, and nothing is waited for when none runs", async () => {
  await repository()
  const ending = Promise.resolve<RunEnding>("landed")
  trackRunEnding(backgroundRunKey(root, SLUG), ending)
  await ending
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  expect(await underwayPlans(root)).toEqual([])
  const { notify, notices } = recordingNotifier()
  expect(await awaitUnderwayRun(() => undefined, root, notify, new Set())).toBeUndefined()
  expect(notices).toEqual([])
})

test("a halted run under way is answered as halted", async () => {
  await repository()
  const halted = Promise.withResolvers<RunEnding>()
  trackRunEnding(backgroundRunKey(root, SLUG), halted.promise)
  const { notify, notices } = recordingNotifier()
  const waited = awaitUnderwayRun(() => undefined, root, notify, new Set())
  expect(await pollUntil(() => notices.length > 0, NOTICE_POLLS)).toBe(true)
  halted.resolve("halted")
  expect(await waited).toEqual({
    slug: SLUG,
    ending: "halted",
  })
})
