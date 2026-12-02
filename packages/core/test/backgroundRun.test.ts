import { expect, setSystemTime, test } from "bun:test"
import {
  abortBackgroundRun,
  abortBackgroundRuns,
  backgroundRunActive,
  backgroundRunKey,
  backgroundRunOutcome,
  clearAutoResumeMarker,
  drainBackgroundRuns,
  readAutoResumeMarker,
  STABLE_RUN_MS,
  trackBackgroundRun,
  UNLOAD_REASON,
  writeAutoResumeMarker,
} from "../src/backgroundRun.ts"
import {
  OTHER_OWNER,
  OWNER,
  PRIOR_RELOAD_ATTEMPTS,
  registerBackgroundRunFixtures,
  SLUG,
} from "./backgroundRunFixtures.ts"

const fixture = registerBackgroundRunFixtures()

test("a host unload leaves an incremented resume marker that settlement preserves", async () => {
  const root = await fixture()
  const key = backgroundRunKey(root, SLUG)
  const controller = new AbortController()
  const { promise: outcome, resolve: settle } = Promise.withResolvers<string>()
  trackBackgroundRun({ root, slug: SLUG }, controller, outcome, { owner: OWNER, priorAttempts: 1 })
  expect(backgroundRunActive(key)).toBe(true)
  abortBackgroundRuns(OWNER)
  expect(controller.signal.aborted).toBe(true)
  expect((controller.signal.reason as Error).message).toBe(UNLOAD_REASON)
  expect(readAutoResumeMarker(root, SLUG)).toMatchObject({ attempts: 2, reason: UNLOAD_REASON })
  settle("stopped")
  await outcome
  await Promise.resolve()
  expect(readAutoResumeMarker(root, SLUG)?.attempts).toBe(2)
  expect(backgroundRunActive(key)).toBe(false)
})

test("a normally settled run clears its marker", async () => {
  const root = await fixture()
  writeAutoResumeMarker(root, SLUG, { at: 1, attempts: 1, reason: "plugin unloaded" })
  trackBackgroundRun({ root, slug: SLUG }, new AbortController(), Promise.resolve("landed"), {
    owner: OWNER,
  })
  await Promise.resolve()
  await Promise.resolve()
  expect(readAutoResumeMarker(root, SLUG)).toBeUndefined()
})

test("markers can be cleared explicitly", async () => {
  const root = await fixture()
  writeAutoResumeMarker(root, SLUG, { at: 1, attempts: 0, reason: "plugin unloaded" })
  expect(readAutoResumeMarker(root, SLUG)?.attempts).toBe(0)
  clearAutoResumeMarker(root, SLUG)
  expect(readAutoResumeMarker(root, SLUG)).toBeUndefined()
})

test("an auto-resumed run carries its prior attempts after the factory clears the marker", async () => {
  const root = await fixture()
  // startFactory removes the marker once it holds the lock, so only the run remembers the count.
  trackBackgroundRun({ root, slug: SLUG }, new AbortController(), Promise.resolve("stopped"), {
    owner: OWNER,
    priorAttempts: PRIOR_RELOAD_ATTEMPTS,
  })
  abortBackgroundRuns(OWNER)
  expect(readAutoResumeMarker(root, SLUG)?.attempts).toBe(PRIOR_RELOAD_ATTEMPTS + 1)
})

test("an unload after a stable stretch of running restarts the reload budget", async () => {
  const root = await fixture()
  trackBackgroundRun({ root, slug: SLUG }, new AbortController(), Promise.resolve("stopped"), {
    owner: OWNER,
    priorAttempts: PRIOR_RELOAD_ATTEMPTS,
  })
  setSystemTime(new Date(Date.now() + STABLE_RUN_MS))
  try {
    abortBackgroundRuns(OWNER)
  } finally {
    setSystemTime()
  }
  expect(readAutoResumeMarker(root, SLUG)?.attempts).toBe(1)
})

test("a manual start resets the reload budget", async () => {
  const root = await fixture()
  trackBackgroundRun({ root, slug: SLUG }, new AbortController(), Promise.resolve("stopped"), {
    owner: OWNER,
  })
  abortBackgroundRuns(OWNER)
  expect(readAutoResumeMarker(root, SLUG)?.attempts).toBe(1)
})

test("repeated unload aborts of one unsettled run record a single reload attempt", async () => {
  const root = await fixture()
  const { promise: outcome, resolve: settle } = Promise.withResolvers<string>()
  trackBackgroundRun({ root, slug: SLUG }, new AbortController(), outcome, { owner: OWNER })
  abortBackgroundRuns(OWNER)
  abortBackgroundRuns(OWNER)
  expect(readAutoResumeMarker(root, SLUG)?.attempts).toBe(1)
  settle("stopped")
  await outcome
})

test("a run admitted during unload is aborted alone and keeps its marker after settling", async () => {
  const root = await fixture()
  const key = backgroundRunKey(root, SLUG)
  const other = new AbortController()
  const { promise: otherOutcome, resolve: settleOther } = Promise.withResolvers<string>()
  trackBackgroundRun({ root, slug: "0002-other" }, other, otherOutcome, { owner: OWNER })
  // The admission's own controller already observed the unload before the run was tracked.
  const controller = new AbortController()
  controller.abort(new Error("plugin unloaded"))
  const { promise: outcome, resolve: settle } = Promise.withResolvers<string>()
  trackBackgroundRun({ root, slug: SLUG }, controller, outcome, {
    owner: OWNER,
    priorAttempts: PRIOR_RELOAD_ATTEMPTS,
  })
  abortBackgroundRun(key)
  abortBackgroundRun(key)
  abortBackgroundRun(backgroundRunKey(root, "0003-unknown"))
  expect(readAutoResumeMarker(root, SLUG)?.attempts).toBe(PRIOR_RELOAD_ATTEMPTS + 1)
  expect(other.signal.aborted).toBe(false)
  expect(readAutoResumeMarker(root, "0002-other")).toBeUndefined()
  expect(readAutoResumeMarker(root, "0003-unknown")).toBeUndefined()
  settle("stopped safely before starting: implementation was interrupted")
  await outcome
  await Promise.resolve()
  expect(backgroundRunActive(key)).toBe(false)
  expect(readAutoResumeMarker(root, SLUG)?.attempts).toBe(PRIOR_RELOAD_ATTEMPTS + 1)
  settleOther("landed")
})

test("one plugin instance's unload aborts and drains only the runs it owns", async () => {
  const root = await fixture()
  const ownedKey = backgroundRunKey(root, SLUG)
  const otherKey = backgroundRunKey(root, "0002-other")
  const owned = new AbortController()
  const other = new AbortController()
  const { promise: ownedOutcome, resolve: settleOwned } = Promise.withResolvers<string>()
  const { promise: otherOutcome, resolve: settleOther } = Promise.withResolvers<string>()
  trackBackgroundRun({ root, slug: SLUG }, owned, ownedOutcome, { owner: OWNER })
  trackBackgroundRun({ root, slug: "0002-other" }, other, otherOutcome, { owner: OTHER_OWNER })
  abortBackgroundRuns(OWNER)
  expect(owned.signal.aborted).toBe(true)
  expect(readAutoResumeMarker(root, SLUG)?.attempts).toBe(1)
  expect(other.signal.aborted).toBe(false)
  expect(readAutoResumeMarker(root, "0002-other")).toBeUndefined()
  settleOwned("stopped")
  await drainBackgroundRuns(OWNER)
  expect(backgroundRunActive(ownedKey)).toBe(false)
  expect(backgroundRunOutcome(ownedKey)).toBeUndefined()
  // The other instance's run is still tracked, so its own unload can abort and drain it.
  expect(backgroundRunActive(otherKey)).toBe(true)
  expect(backgroundRunOutcome(otherKey)).toBe(otherOutcome)
  abortBackgroundRuns(OTHER_OWNER)
  expect(other.signal.aborted).toBe(true)
  expect(readAutoResumeMarker(root, "0002-other")?.attempts).toBe(1)
  settleOther("stopped")
  await drainBackgroundRuns(OTHER_OWNER)
  expect(backgroundRunActive(otherKey)).toBe(false)
  expect(backgroundRunOutcome(otherKey)).toBeUndefined()
})

test("draining an owner keeps a newer run another instance started for the same plan", async () => {
  const root = await fixture()
  const key = backgroundRunKey(root, SLUG)
  trackBackgroundRun({ root, slug: SLUG }, new AbortController(), Promise.resolve("stopped"), {
    owner: OWNER,
  })
  await Promise.resolve()
  const { promise: newer, resolve: settle } = Promise.withResolvers<string>()
  trackBackgroundRun({ root, slug: SLUG }, new AbortController(), newer, { owner: OTHER_OWNER })
  await drainBackgroundRuns(OWNER)
  expect(backgroundRunActive(key)).toBe(true)
  expect(backgroundRunOutcome(key)).toBe(newer)
  settle("landed")
})
