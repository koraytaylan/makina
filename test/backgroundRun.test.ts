import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  abortBackgroundRun,
  abortBackgroundRuns,
  backgroundRunActive,
  backgroundRunKey,
  clearAutoResumeMarker,
  drainBackgroundRuns,
  readAutoResumeMarker,
  trackBackgroundRun,
  writeAutoResumeMarker,
} from "../src/backgroundRun.ts"
import { slugDir } from "../src/checkpoint.ts"

const SLUG = "0001-background"
const PRIOR_RELOAD_ATTEMPTS = 2
const roots: string[] = []

afterEach(async () => {
  await drainBackgroundRuns()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function fixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "makina-background-"))
  roots.push(root)
  return root
}

test("a host unload leaves an incremented resume marker that settlement preserves", async () => {
  const root = await fixture()
  const key = backgroundRunKey(root, SLUG)
  const controller = new AbortController()
  let settle: (value: string) => void = () => undefined
  const outcome = new Promise<string>((resolve) => {
    settle = resolve
  })
  writeAutoResumeMarker(root, SLUG, { at: 1, attempts: 1, reason: "plugin unloaded" })
  trackBackgroundRun(key, controller, outcome)
  expect(backgroundRunActive(key)).toBe(true)
  abortBackgroundRuns()
  expect(controller.signal.aborted).toBe(true)
  expect(readAutoResumeMarker(root, SLUG)?.attempts).toBe(2)
  settle("stopped")
  await outcome
  await Promise.resolve()
  expect(readAutoResumeMarker(root, SLUG)?.attempts).toBe(2)
  expect(backgroundRunActive(key)).toBe(false)
})

test("a normally settled run clears its marker", async () => {
  const root = await fixture()
  writeAutoResumeMarker(root, SLUG, { at: 1, attempts: 1, reason: "plugin unloaded" })
  const key = backgroundRunKey(root, SLUG)
  trackBackgroundRun(key, new AbortController(), Promise.resolve("landed"))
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
  const key = backgroundRunKey(root, SLUG)
  // startFactory removes the marker once it holds the lock, so only the run remembers the count.
  trackBackgroundRun(key, new AbortController(), Promise.resolve("stopped"), {
    priorAttempts: PRIOR_RELOAD_ATTEMPTS,
  })
  abortBackgroundRuns()
  expect(readAutoResumeMarker(root, SLUG)?.attempts).toBe(PRIOR_RELOAD_ATTEMPTS + 1)
})

test("a manual start resets the reload budget", async () => {
  const root = await fixture()
  const key = backgroundRunKey(root, SLUG)
  trackBackgroundRun(key, new AbortController(), Promise.resolve("stopped"))
  abortBackgroundRuns()
  expect(readAutoResumeMarker(root, SLUG)?.attempts).toBe(1)
})

test("repeated unload aborts of one unsettled run record a single reload attempt", async () => {
  const root = await fixture()
  const key = backgroundRunKey(root, SLUG)
  let settle: (value: string) => void = () => undefined
  const outcome = new Promise<string>((resolve) => {
    settle = resolve
  })
  trackBackgroundRun(key, new AbortController(), outcome)
  abortBackgroundRuns()
  abortBackgroundRuns()
  expect(readAutoResumeMarker(root, SLUG)?.attempts).toBe(1)
  settle("stopped")
  await outcome
})

test("a run admitted during unload is aborted alone and keeps its marker after settling", async () => {
  const root = await fixture()
  const key = backgroundRunKey(root, SLUG)
  const otherKey = backgroundRunKey(root, "0002-other")
  const other = new AbortController()
  let settleOther: (value: string) => void = () => undefined
  trackBackgroundRun(
    otherKey,
    other,
    new Promise<string>((resolve) => {
      settleOther = resolve
    }),
  )
  // The admission's own controller already observed the unload before the run was tracked.
  const controller = new AbortController()
  controller.abort(new Error("plugin unloaded"))
  let settle: (value: string) => void = () => undefined
  const outcome = new Promise<string>((resolve) => {
    settle = resolve
  })
  trackBackgroundRun(key, controller, outcome, { priorAttempts: PRIOR_RELOAD_ATTEMPTS })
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

test("a marker is renamed into place and a failed write leaves no temporary file", async () => {
  const root = await fixture()
  const marker = { at: 1, attempts: 1, reason: "plugin unloaded" }
  expect(writeAutoResumeMarker(root, SLUG, marker)).toBe(true)
  expect(await readdir(slugDir(root, SLUG))).toEqual(["auto-resume.json"])
  expect(readAutoResumeMarker(root, SLUG)).toEqual(marker)
  // A non-empty directory at the marker path makes the final rename fail.
  clearAutoResumeMarker(root, SLUG)
  await mkdir(join(slugDir(root, SLUG), "auto-resume.json", "keep"), { recursive: true })
  await writeFile(join(slugDir(root, SLUG), "auto-resume.json", "keep", "data"), "user data")
  expect(writeAutoResumeMarker(root, SLUG, marker)).toBe(false)
  expect(await readdir(slugDir(root, SLUG))).toEqual(["auto-resume.json"])
  expect(readAutoResumeMarker(root, SLUG)).toBeUndefined()
})
