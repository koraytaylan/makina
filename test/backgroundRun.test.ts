import { afterEach, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  abortBackgroundRuns,
  backgroundRunActive,
  backgroundRunKey,
  clearAutoResumeMarker,
  drainBackgroundRuns,
  readAutoResumeMarker,
  trackBackgroundRun,
  writeAutoResumeMarker,
} from "../src/backgroundRun.ts"

const SLUG = "0001-background"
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
