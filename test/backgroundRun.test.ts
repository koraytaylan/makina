import { afterEach, expect, setSystemTime, test } from "bun:test"
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  abortBackgroundRun,
  abortBackgroundRuns,
  backgroundRunActive,
  backgroundRunKey,
  backgroundRunOutcome,
  backgroundRunResumeAttempts,
  clearAutoResumeMarker,
  drainBackgroundRuns,
  readAutoResumeMarker,
  STABLE_RUN_MS,
  trackBackgroundRun,
  UNLOAD_REASON,
  writeAutoResumeMarker,
} from "../src/backgroundRun.ts"
import { slugDir } from "../src/checkpoint.ts"
import { PERMISSION_MODULUS } from "../src/config.ts"
import { XDG_STATE_HOME_KEY } from "../src/externalKeys.ts"
import { PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE } from "../src/fsPath.ts"
import { withEnv } from "./env.ts"
import { scratchDirectories } from "./execution.ts"

const SLUG = "0001-background"
const PRIOR_RELOAD_ATTEMPTS = 2
/** Owner tokens standing in for two coexisting plugin instances in one process. */
const OWNER = { instance: "first" }
const OTHER_OWNER = { instance: "second" }
afterEach(async () => {
  await drainBackgroundRuns(OWNER)
  await drainBackgroundRuns(OTHER_OWNER)
})

const fixture = scratchDirectories("makina-background-")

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

test("a marker is renamed into place and a failed write leaves no temporary file", async () => {
  const root = await fixture()
  const marker = { at: 1, attempts: 1, reason: "plugin unloaded" }
  expect(writeAutoResumeMarker(root, SLUG, marker)).toBe(true)
  expect(await readdir(slugDir(root, SLUG))).toEqual(["auto-resume.json"])
  expect((await stat(slugDir(root, SLUG))).mode % PERMISSION_MODULUS).toBe(PRIVATE_DIRECTORY_MODE)
  const markerMode = (await stat(join(slugDir(root, SLUG), "auto-resume.json"))).mode
  expect(markerMode % PERMISSION_MODULUS).toBe(PRIVATE_FILE_MODE)
  expect(readAutoResumeMarker(root, SLUG)).toEqual(marker)
  // A non-empty directory at the marker path makes the final rename fail.
  clearAutoResumeMarker(root, SLUG)
  await mkdir(join(slugDir(root, SLUG), "auto-resume.json", "keep"), { recursive: true })
  await writeFile(join(slugDir(root, SLUG), "auto-resume.json", "keep", "data"), "user data")
  expect(writeAutoResumeMarker(root, SLUG, marker)).toBe(false)
  expect(await readdir(slugDir(root, SLUG))).toEqual(["auto-resume.json"])
  expect(() => readAutoResumeMarker(root, SLUG)).toThrow()
})

test("only an unload whose resume marker was written records attempts for that exact outcome", async () => {
  const root = await fixture()
  const key = backgroundRunKey(root, SLUG)
  // Every tracked outcome settles before the test ends, so the owners' drains never hang.
  const settlers: Array<(value: string) => void> = []
  const pending = (): Promise<string> => {
    const { promise, resolve } = Promise.withResolvers<string>()
    settlers.push(resolve)
    return promise
  }
  const settled = pending()
  trackBackgroundRun({ root, slug: SLUG }, new AbortController(), settled, {
    owner: OWNER,
    priorAttempts: PRIOR_RELOAD_ATTEMPTS,
  })
  expect(backgroundRunResumeAttempts(key, settled)).toBeUndefined()
  abortBackgroundRun(key)
  expect(backgroundRunResumeAttempts(key, settled)).toBe(PRIOR_RELOAD_ATTEMPTS + 1)
  // Another outcome for the same plan never inherits the record.
  expect(backgroundRunResumeAttempts(key, pending())).toBeUndefined()

  // A failed marker write leaves the run aborted but records no pending resume.
  const failing = await fixture()
  const failingKey = backgroundRunKey(failing, SLUG)
  await mkdir(join(slugDir(failing, SLUG), "auto-resume.json", "keep"), { recursive: true })
  const controller = new AbortController()
  const unmarked = pending()
  trackBackgroundRun({ root: failing, slug: SLUG }, controller, unmarked, { owner: OTHER_OWNER })
  abortBackgroundRun(failingKey)
  expect(controller.signal.aborted).toBe(true)
  expect(backgroundRunResumeAttempts(failingKey, unmarked)).toBeUndefined()
  for (const settle of settlers) {
    settle("stopped")
  }
})

test("a freshly evaluated module copy shares the registry and sees a predecessor's run", async () => {
  const root = await fixture()
  const key = backgroundRunKey(root, SLUG)
  // A query suffix makes Bun evaluate a second, independent copy of the module, as a reload may.
  const reloaded = (await import(
    `../src/backgroundRun.ts?reload=${Date.now()}`
  )) as typeof import("../src/backgroundRun.ts")
  const { promise: outcome, resolve: settle } = Promise.withResolvers<string>()
  trackBackgroundRun({ root, slug: SLUG }, new AbortController(), outcome, { owner: OWNER })
  expect(reloaded.backgroundRunActive).not.toBe(backgroundRunActive)
  expect(reloaded.backgroundRunActive(key)).toBe(true)
  expect(reloaded.backgroundRunOutcome(key)).toBe(outcome)
  // Another owner's unload through the reloaded copy leaves the run untouched.
  reloaded.abortBackgroundRuns(OTHER_OWNER)
  expect(backgroundRunActive(key)).toBe(true)
  settle("landed")
  await reloaded.drainBackgroundRuns(OWNER)
  expect(backgroundRunActive(key)).toBe(false)
  expect(backgroundRunOutcome(key)).toBeUndefined()
})

test("a resume marker that cannot be written leaves a durable diagnostic", async () => {
  const state = await fixture()
  const root = await fixture()
  const blockedRoot = join(root, "not-a-directory")
  await writeFile(blockedRoot, "")
  await withEnv({ [XDG_STATE_HOME_KEY]: state }, async () => {
    const controller = new AbortController()
    const { promise: outcome, resolve: settle } = Promise.withResolvers<string>()
    trackBackgroundRun({ root: blockedRoot, slug: SLUG }, controller, outcome, { owner: OWNER })
    abortBackgroundRun(backgroundRunKey(blockedRoot, SLUG))
    expect(controller.signal.aborted).toBe(true)
    const log = await readFile(join(state, "makina", "diagnostics.log"), "utf8")
    expect(log).toContain(`could not record the automatic resume for ${SLUG}`)
    settle("stopped")
    await outcome
  })
})

test("only a missing or unparsable resume marker reads as absent; another read failure throws", async () => {
  const root = await fixture()
  expect(readAutoResumeMarker(root, SLUG)).toBeUndefined()
  await mkdir(slugDir(root, SLUG), { recursive: true })
  await writeFile(join(slugDir(root, SLUG), "auto-resume.json"), "{ not json")
  expect(readAutoResumeMarker(root, SLUG)).toBeUndefined()
  await rm(join(slugDir(root, SLUG), "auto-resume.json"))
  await mkdir(join(slugDir(root, SLUG), "auto-resume.json"))
  let thrown: NodeJS.ErrnoException | undefined
  try {
    readAutoResumeMarker(root, SLUG)
  } catch (error) {
    thrown = error as NodeJS.ErrnoException
  }
  expect(thrown?.code).toBe("EISDIR")
})
