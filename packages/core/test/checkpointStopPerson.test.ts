/** Which stop marker reasons are a person's, as the Now view tells a parked run from a stopped one. */
import { expect, test } from "bun:test"
import { acquireLock } from "../src/checkpointLock.ts"
import {
  isAutomaticRepairStopReason,
  isPersonStopReason,
  requestStop,
  STOP_SOURCES,
  stopRequestReason,
} from "../src/checkpointStop.ts"
import { forEachSequentially } from "../src/sequential.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-person-stop-")

const SLUG = "0001-a"

test("a person's stop is every marker route but the automatic repair's own limit", async () => {
  const root = await scratch()
  const release = await acquireLock(root, SLUG)
  try {
    await forEachSequentially(STOP_SOURCES, async (source) => {
      await requestStop(root, SLUG, source)
      const reason = await stopRequestReason(root, SLUG)
      expect(reason).toBeDefined()
      expect(isPersonStopReason(reason ?? "")).toBe(source !== "automatic-repair")
    })
  } finally {
    await release()
  }
})

test("an unattributed marker is a person's stop; an unload is not", () => {
  expect(isPersonStopReason("stop requested from an unidentified source")).toBe(true)
  expect(isPersonStopReason("interrupted: plugin unloaded")).toBe(false)
  expect(isPersonStopReason("")).toBe(false)
})

test("only the automatic repair's own limit is the automatic repair's stop", async () => {
  const root = await scratch()
  const release = await acquireLock(root, SLUG)
  try {
    await forEachSequentially(STOP_SOURCES, async (source) => {
      await requestStop(root, SLUG, source)
      const reason = await stopRequestReason(root, SLUG)
      expect(isAutomaticRepairStopReason(reason ?? "")).toBe(source === "automatic-repair")
    })
  } finally {
    await release()
  }
  expect(isAutomaticRepairStopReason("interrupted: plugin unloaded")).toBe(false)
  expect(isAutomaticRepairStopReason("")).toBe(false)
})
