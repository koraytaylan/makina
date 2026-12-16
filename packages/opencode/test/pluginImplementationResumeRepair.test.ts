import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test"
import { rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import {
  readAutoResumeMarker,
  SELF_REPAIR_REASON,
  writeAutoResumeMarker,
} from "@makina/core/backgroundRun.ts"
import { selfRepairLockPath, stopRequestPath } from "@makina/core/checkpoint.ts"
import { requestStop, stopRequestReason } from "@makina/core/checkpointStop.ts"
import { MAX_AUTO_RESUME_ATTEMPTS } from "@makina/core/pluginContract.ts"
import { autoResumePassesSettled } from "@makina/core/supervisedRuns.ts"
import { CommandSessions, RESULT_SLUG } from "./commandSessions.ts"
import {
  cleanUpCommandFixtures,
  command,
  executeFactory,
  FAILING_PROOF_SETTINGS,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  repository,
  root,
} from "./pluginImplementationHarness.ts"
import { eventually, resumeNotice } from "./pluginImplementationScenarios.ts"

const locks = await import("@makina/core/checkpointLock.ts")

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
afterEach(cleanUpCommandFixtures)

/**
 * Leave one saved failed run that no instance supervises: its automatic repair was stopped from the
 * dashboard, and that stop is lifted, so the next load may adopt the run for repair.
 */
async function unsupervisedFailedRun(api: CommandSessions): Promise<void> {
  await repository(FAILING_PROOF_SETTINGS)
  const { tool, dispose } = await command(api)
  api.onRepair = () => requestStop(root, RESULT_SLUG, "dashboard")
  const report = await executeFactory(tool)
  if (!report.startsWith("failed:")) {
    throw new Error(`expected a failed run, got: ${report}`)
  }
  await api.waitForReportContaining("Automatic repair stopped:")
  api.onRepair = undefined
  await dispose()
  await rm(stopRequestPath(root, RESULT_SLUG), { force: true })
}

/** Whether a load announced that it resumes the fixture plan, which it does before any admission or repair. */
const resumeAnnounced = (api: CommandSessions): boolean =>
  api.notices.some((notice) => JSON.stringify(notice).includes(`Resuming plan ${RESULT_SLUG}`))

/** Load one plugin instance and wait until its startup auto-resume pass has judged every saved run. */
async function loadAndSettle(
  api: CommandSessions,
  setup: Parameters<typeof command>[3] = {},
): Promise<Awaited<ReturnType<typeof command>>> {
  const instance = await command(api, true, undefined, setup)
  await autoResumePassesSettled(root)
  return instance
}

test("a failed run whose repair spent its reload budget is held back by a stop marker, so no later load repairs it again", async () => {
  const api = new CommandSessions(() => root)
  await unsupervisedFailedRun(api)
  let repairs = 0
  api.onRepair = () => {
    repairs += 1
    return requestStop(root, RESULT_SLUG, "dashboard")
  }
  writeAutoResumeMarker(root, RESULT_SLUG, {
    at: Date.now(),
    attempts: MAX_AUTO_RESUME_ATTEMPTS,
    reason: SELF_REPAIR_REASON,
  })
  const first = await loadAndSettle(api)
  expect(resumeNotice(api)).toContain(
    `auto-resume skipped after ${MAX_AUTO_RESUME_ATTEMPTS} host reload attempts`,
  )
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeUndefined()
  expect(await stopRequestReason(root, RESULT_SLUG)).toContain("the automatic repair's own limit")
  await first.dispose()
  await loadAndSettle(api)
  expect(resumeAnnounced(api)).toBe(false)
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeUndefined()
  expect(await stopRequestReason(root, RESULT_SLUG)).toContain("the automatic repair's own limit")
  expect(repairs).toBe(0)
})

test("a stop a person requests while a spent reload budget holds the repair back stays theirs, and the run is still held back", async () => {
  const api = new CommandSessions(() => root)
  await unsupervisedFailedRun(api)
  writeAutoResumeMarker(root, RESULT_SLUG, {
    at: Date.now(),
    attempts: MAX_AUTO_RESUME_ATTEMPTS,
    reason: SELF_REPAIR_REASON,
  })
  // The lock the stop marker is written under makes the plan stoppable, so a person's stop lands first.
  const acquire = locks.acquireSelfRepairLock
  const locked = spyOn(locks, "acquireSelfRepairLock").mockImplementation(async (...where) => {
    const release = await acquire(...where)
    await requestStop(root, RESULT_SLUG, "dashboard")
    return release
  })
  try {
    await loadAndSettle(api)
  } finally {
    locked.mockRestore()
  }
  expect(resumeNotice(api)).toContain(
    `auto-resume skipped after ${MAX_AUTO_RESUME_ATTEMPTS} host reload attempts`,
  )
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeUndefined()
  expect(await stopRequestReason(root, RESULT_SLUG)).toBe("stop requested from the dashboard")
})

test("a failed run whose repair spent its reload budget keeps its marker while its stop marker cannot be written", async () => {
  const api = new CommandSessions(() => root)
  await unsupervisedFailedRun(api)
  const marker = { at: Date.now(), attempts: MAX_AUTO_RESUME_ATTEMPTS, reason: SELF_REPAIR_REASON }
  writeAutoResumeMarker(root, RESULT_SLUG, marker)
  // A live automatic repair's lock refuses the lock the stop marker is written under.
  await writeFile(selfRepairLockPath(root, RESULT_SLUG), JSON.stringify({ pid: process.pid }))
  const lines: string[] = []
  await loadAndSettle(api, { setup: { log: (line) => lines.push(line) } })
  expect(lines).toContainEqual(
    expect.stringContaining(
      `makina could not hold back the repair of ${RESULT_SLUG}, so its automatic resume is kept: an automatic repair appears active`,
    ),
  )
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toEqual(marker)
  expect(await stopRequestReason(root, RESULT_SLUG)).toBeUndefined()
  expect(resumeNotice(api)).toBeUndefined()
})

test("a refused resume of a failed run's repair keeps its repair marker, so the next load continues the repair", async () => {
  const api = new CommandSessions(() => root)
  await unsupervisedFailedRun(api)
  let repairs = 0
  api.onRepair = () => {
    repairs += 1
    return requestStop(root, RESULT_SLUG, "dashboard")
  }
  writeAutoResumeMarker(root, RESULT_SLUG, {
    at: Date.now(),
    attempts: 0,
    reason: SELF_REPAIR_REASON,
  })
  const settings = join(root, ".makina/factory.toml")
  const valid = await Bun.file(settings).text()
  await writeFile(settings, `concurrency = "many"\n${valid}`)
  const refused = await loadAndSettle(api)
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toEqual({
    at: expect.any(Number),
    attempts: 1,
    reason: SELF_REPAIR_REASON,
  })
  expect(repairs).toBe(0)
  await refused.dispose()
  await writeFile(settings, valid)
  await loadAndSettle(api)
  expect(await eventually(() => repairs === 1)).toBe(true)
  await api.waitForReportContaining("Automatic repair stopped:")
})
