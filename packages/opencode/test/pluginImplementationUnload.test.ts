import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { attemptRecordDirectory } from "@makina/core/attemptRecord.ts"
import {
  abortBackgroundRun,
  backgroundRunKey,
  backgroundRunOutcome,
  readAutoResumeMarker,
  trackBackgroundRun,
  writeAutoResumeMarker,
} from "@makina/core/backgroundRun.ts"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { requestStop } from "@makina/core/checkpointStop.ts"
import { IMPLEMENT_COMMAND_NAME } from "@makina/core/commandText.ts"
import { gitOk } from "@makina/core/git.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import type { RunEnding } from "@makina/core/pluginContract.ts"
import { trackRunEnding } from "@makina/core/supervisedRuns.ts"
import { completeReport } from "@makina/core/test/developerReport.ts"
import { CommandSessions, REPAIR_ARCHITECT_TITLE, RESULT_SLUG } from "./commandSessions.ts"
import {
  BROAD_TOUCHES,
  cleanUpCommandFixtures,
  command,
  commitBroadTouches,
  EXACT_TOUCH,
  executeFactory,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  LOCK_HOLD_MS,
  latestInstanceUnload,
  PASSING_PROOF_SETTINGS,
  READY_ARCHITECTURE,
  READY_PREFLIGHT,
  RESULT_TASK_PATH,
  repository,
  root,
} from "./pluginImplementationHarness.ts"
import {
  eventually,
  factoryReports,
  interruptedRun,
  RELOAD_INTERRUPTION,
  reloadInterruptions,
  resumedOutcome,
  resumeNotice,
  unloadFixtureRun,
} from "./pluginImplementationScenarios.ts"

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
afterEach(cleanUpCommandFixtures)

test("a start refused for a defect of the plan is repaired automatically, then started and reported once", async () => {
  await repository(PASSING_PROOF_SETTINGS, {
    preflight: READY_PREFLIGHT,
    architecture: READY_ARCHITECTURE,
  })
  await commitBroadTouches()
  const api = new CommandSessions(() => root)
  const { tool } = await command(api)
  api.repairWorker = async (role) => {
    if (role === "reviewer") {
      return JSON.stringify({
        verdict: "ACCEPT",
        findings: [],
        targets: [RESULT_SLUG],
        checks: [{ command: "git diff --check", exitCode: 0, output: "" }],
      })
    }
    // The repair narrows the task to the one file it edits and commits the corrected record.
    const path = join(root, RESULT_TASK_PATH)
    await writeFile(path, (await readFile(path, "utf8")).replace(BROAD_TOUCHES, EXACT_TOUCH))
    await commitAll(root, "docs: name the task's exact touch")
    return completeReport("Narrowed the task's touches to the one file it edits.")
  }
  const started = await executeFactory(tool)
  expect(started).toStartWith(
    "Makina could not start docs/plans/0001-result yet: pending tasks exceed the junior-task bounds",
  )
  expect(started).toContain("Makina is repairing the plan automatically")
  const notice = await api.waitForNoticeContaining("is repairing the run of docs/plans/0001-result")
  expect(String(notice.description)).toContain("junior-task bounds")
  const report = await api.waitForReportContaining("completed: plan 0001-result")
  expect(factoryReports(api)).toEqual([report])
  expect(
    api.children.filter((child) => String(child.title).startsWith(REPAIR_ARCHITECT_TITLE)),
  ).toHaveLength(1)
})

test("a stopped repair of a refused start reports the refusal and the stop without starting the run", async () => {
  await repository()
  await commitBroadTouches()
  const before = await gitOk(root, ["rev-parse", "HEAD"])
  const api = new CommandSessions(() => root)
  const { tool } = await command(api)
  api.onRepair = () => requestStop(root, RESULT_SLUG, "dashboard")
  expect(await executeFactory(tool)).toContain("Makina is repairing the plan automatically")
  const report = await api.waitForReportContaining("Automatic repair stopped:")
  expect(report).toContain(
    "Makina factory report for docs/plans/0001-result:\n\nrefused: pending tasks exceed the junior-task bounds",
  )
  expect(factoryReports(api)).toEqual([report])
  expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(before)
  expect(await loadCheckpoint(root, RESULT_SLUG)).toBeUndefined()
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeUndefined()
})

test("a dashboard stop request stops the background run and resume completes", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { tool } = await command(api)
  api.onDevelop = () => requestStop(root, RESULT_SLUG, "dashboard")
  expect(await executeFactory(tool)).toContain("stopped safely:")
  // A stop seen before landing makes the resume develop again, which must not stop it too.
  api.onDevelop = undefined
  const state = await Bun.file(join(root, ".makina/factory/0001-result/state.json")).json()
  expect(state.phase).toBe("stopped")
  expect(await executeFactory(tool)).toContain("completed: plan 0001-result")
})

test("a plugin unload names the interruption and the next plugin instance auto-resumes it", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { tool } = await command(api)
  api.onDevelop = unloadFixtureRun
  const report = await executeFactory(tool)
  expect(report).toContain("stopped safely:")
  expect(report).toContain("reason: interrupted: plugin unloaded")
  const state = await Bun.file(join(root, ".makina/factory/0001-result/state.json")).json()
  expect(state.stopReason).toBe("interrupted: plugin unloaded")
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeDefined()

  // The interrupted run is not final: one notice keeps its cause without manual-resume advice.
  const interruption = await api.waitForNoticeContaining(RELOAD_INTERRUPTION)
  expect(String(interruption.description)).toContain("reason: interrupted: plugin unloaded")
  expect(String(interruption.description)).toContain("0/1 task(s) landed")
  expect(String(interruption.description)).toContain("resumes the run automatically")
  expect(String(interruption.description)).not.toContain(`resume with /${IMPLEMENT_COMMAND_NAME}`)

  api.onDevelop = undefined
  const interruptedOutcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  await command(api)
  const resumed = await resumedOutcome(interruptedOutcome)
  expect(resumed).toBeDefined()
  expect(await resumed).toContain("completed: plan 0001-result")
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeUndefined()
  await api.waitForReportContaining("completed: plan 0001-result")
  expect(factoryReports(api)).toHaveLength(1)
  expect(factoryReports(api)[0]).toContain("completed: plan 0001-result")
  expect(reloadInterruptions(api)).toHaveLength(1)
})

test("a successor waits for an unloaded predecessor still draining here, then resumes the run", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  await interruptedRun(api)
  // Stand in for the predecessor: its run is aborted for the unload but has not settled yet.
  const draining = Promise.withResolvers<string>()
  const predecessor = new AbortController()
  const planKey = backgroundRunKey(root, RESULT_SLUG)
  trackBackgroundRun({ root, slug: RESULT_SLUG }, predecessor, draining.promise, { owner: {} })
  abortBackgroundRun(planKey)
  await command(api)
  await new Promise((resolve) => setTimeout(resolve, LOCK_HOLD_MS))
  // Abandoning here would leave the marker for a reload that may never come.
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeDefined()
  expect(resumeNotice(api)).toBeUndefined()
  draining.resolve("stopped")
  expect(await eventually(() => readAutoResumeMarker(root, RESULT_SLUG) === undefined)).toBe(true)
  expect(await eventually(() => backgroundRunOutcome(planKey) !== draining.promise)).toBe(true)
})

test("an unload during auto-resume admission keeps the marker for the next plugin instance", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  await interruptedRun(api)
  // The resuming instance unloads while its preflight is in flight, so admission sees the unload.
  api.onPreflight = async () => {
    const unload = await latestInstanceUnload
    await unload?.()
  }
  await command(api)
  const admissions = attemptRecordDirectory(root, RESULT_SLUG, "admissions")
  const refusedByUnload = () =>
    existsSync(admissions) &&
    readdirSync(admissions).some((name) =>
      // A record still being written reads as not there yet.
      readFileSync(join(admissions, name), "utf8").includes(
        "stopped safely before admission: plugin unloaded",
      ),
    )
  expect(await eventually(refusedByUnload)).toBe(true)
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeDefined()
  expect(resumeNotice(api)).toBeUndefined()
})

test("a user stop whose concurrent failure mentions an unload is never auto-resumed", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { tool } = await command(api)
  api.onDevelop = () => requestStop(root, RESULT_SLUG, "dashboard")
  expect(await executeFactory(tool)).toContain("stopped safely:")
  api.onDevelop = undefined
  const statePath = join(root, ".makina/factory/0001-result/state.json")
  const state = await Bun.file(statePath).json()
  expect(state.stopReason).not.toStartWith("interrupted: plugin unloaded")
  state.stopReason = `${state.stopReason}; concurrent failure: role crashed after plugin unloaded`
  await writeFile(statePath, JSON.stringify(state))
  writeAutoResumeMarker(root, RESULT_SLUG, {
    at: Date.now(),
    attempts: 0,
    reason: "plugin unloaded",
  })
  const stoppedOutcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  await command(api)
  expect(await eventually(() => readAutoResumeMarker(root, RESULT_SLUG) === undefined)).toBe(true)
  expect(backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))).toBe(stoppedOutcome)
  expect((await Bun.file(statePath).json()).phase).toBe("stopped")
})

test("an unload notice with activity warnings drops the manual resume and keeps the warnings last", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { tool } = await command(api)
  api.onDevelop = () => {
    api.failActivity = true
    unloadFixtureRun()
  }
  expect(await executeFactory(tool)).toContain("reason: interrupted: plugin unloaded")
  const interruption = String((await api.waitForNoticeContaining(RELOAD_INTERRUPTION)).description)
  api.failActivity = false
  api.onDevelop = undefined
  const autoResume = "deliver its final report to this conversation."
  const warnings = "\nActivity delivery warning(s): activity delivery unavailable"
  expect(interruption).not.toContain(`resume with /${IMPLEMENT_COMMAND_NAME}`)
  expect(interruption).toContain(`${autoResume}${warnings}`)
  expect(interruption.indexOf(warnings)).toBeGreaterThan(interruption.indexOf(autoResume))
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeDefined()
  // Let the next plugin instance finish the resumed run so no work outlives the test.
  const interruptedOutcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  await command(api)
  expect(await await resumedOutcome(interruptedOutcome)).toContain("completed: plan 0001-result")
})

test("a successor waits while an unloaded predecessor's report delivery is still draining via runEnding", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  await interruptedRun(api)
  const draining = Promise.withResolvers<RunEnding>()
  const planKey = backgroundRunKey(root, RESULT_SLUG)
  trackRunEnding(planKey, draining.promise)
  await command(api)
  await new Promise((resolve) => setTimeout(resolve, LOCK_HOLD_MS))
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeDefined()
  draining.resolve("unfinished")
  expect(await eventually(() => readAutoResumeMarker(root, RESULT_SLUG) === undefined)).toBe(true)
})
