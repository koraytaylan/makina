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
import { autoImplementTargets, plansLeftForPerson } from "@makina/core/modeRuns.ts"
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
const checkpoints = await import("@makina/core/checkpoint.ts")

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

test("a disk fault saving a developer reply leaves the task resumable and starts no repair, even on reload", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const first = await loadAndSettle(api)
  let repairs = 0
  api.onRepair = () => {
    repairs += 1
    return requestStop(root, RESULT_SLUG, "dashboard")
  }
  const save = checkpoints.saveCheckpoint
  let injected = false
  const writes = spyOn(checkpoints, "saveCheckpoint").mockImplementation(async (directory, run) => {
    if (!injected && run.tasks.result?.implementation?.report) {
      injected = true
      const cause = Object.assign(new Error("disk write failed"), { code: "EIO" })
      const wrapped = new Error("atomic replace failed", { cause })
      throw new AggregateError(
        [new Error("write failed", { cause: wrapped })],
        "cannot save the reply",
      )
    }
    await save(directory, run)
  })
  try {
    expect(await executeFactory(first.tool)).toContain("cannot save the reply")
  } finally {
    writes.mockRestore()
  }
  const report = await api.waitForReportContaining("EIO")
  expect(report).toContain("disk write failed")
  expect(report).toContain(`/makina-implement ${RESULT_SLUG}`)
  const fault = await checkpoints.loadCheckpoint(root, RESULT_SLUG)
  expect(fault?.phase).toBe("failed")
  expect(fault?.failureReason).toContain("EIO")
  expect(fault?.fatalHostFault).toBe(true)
  expect(fault?.tasks.result.stage).toBe("develop")
  expect(fault?.tasks.result.failureReason).toBeUndefined()
  expect(fault?.tasks.result.developerFailureCount ?? 0).toBe(0)
  expect(api.children).toHaveLength(1)
  expect(await autoImplementTargets(root)).toEqual([])
  expect(await plansLeftForPerson(root)).toEqual([
    { slug: RESULT_SLUG, reason: expect.stringContaining(`/makina-implement ${RESULT_SLUG}`) },
  ])
  await first.dispose()
  const next = await loadAndSettle(api)
  await next.dispose()
  writeAutoResumeMarker(root, RESULT_SLUG, {
    at: Date.now(),
    attempts: 0,
    reason: SELF_REPAIR_REASON,
  })
  const marked = await loadAndSettle(api)
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeUndefined()
  expect(resumeAnnounced(api)).toBe(false)
  expect(await checkpoints.loadCheckpoint(root, RESULT_SLUG)).toEqual(fault)
  expect(repairs).toBe(0)
  expect(await executeFactory(marked.tool)).toContain(`completed: plan ${RESULT_SLUG}`)
  expect((await checkpoints.loadCheckpoint(root, RESULT_SLUG))?.fatalHostFault).toBeUndefined()
})

test("a failing disk during cleanup cannot replace the original host fault or trigger a repair", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const logs: string[] = []
  const first = await loadAndSettle(api, { setup: { log: (message) => logs.push(message) } })
  const save = checkpoints.saveCheckpoint
  let injected = false
  const writes = spyOn(checkpoints, "saveCheckpoint").mockImplementation(async (directory, run) => {
    if (injected) {
      throw new Error("checkpoint still unwritable")
    }
    if (run.tasks.result?.stage === "gate") {
      injected = true
      throw Object.assign(new Error("no disk space"), { code: "ENOSPC" })
    }
    await save(directory, run)
  })
  try {
    expect(await executeFactory(first.tool)).toContain("ENOSPC")
    const report = await api.waitForReportContaining("ENOSPC")
    expect(report).toContain("no disk space")
    expect(report).toContain(`/makina-implement ${RESULT_SLUG}`)
  } finally {
    writes.mockRestore()
  }
  expect(logs).toContainEqual(expect.stringContaining("Could not preserve interrupted work"))
  expect(logs).toContainEqual(expect.stringContaining("could not record the host fault"))
  expect(api.children).toHaveLength(1)
  expect((await checkpoints.loadCheckpoint(root, RESULT_SLUG))?.phase).toBe("running")
})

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
