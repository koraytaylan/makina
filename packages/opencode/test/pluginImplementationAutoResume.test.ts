import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { existsSync, readdirSync } from "node:fs"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { attemptRecordDirectory } from "@makina/core/attemptRecord.ts"
import {
  backgroundRunKey,
  backgroundRunOutcome,
  readAutoResumeMarker,
} from "@makina/core/backgroundRun.ts"
import { acquireLock } from "@makina/core/checkpointLock.ts"
import { requestStop } from "@makina/core/checkpointStop.ts"
import { IMPLEMENT_COMMAND_NAME } from "@makina/core/commandText.ts"
import { gitOk } from "@makina/core/git.ts"
import { MAX_AUTO_RESUME_ATTEMPTS } from "@makina/core/pluginContract.ts"
import { runEnding } from "@makina/core/supervisedRuns.ts"
import { CommandSessions, RESULT_SLUG } from "./commandSessions.ts"
import {
  cleanUpCommandFixtures,
  command,
  commitBroadTouches,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  repository,
  root,
  TINY_LOCK_WAIT,
} from "./pluginImplementationHarness.ts"
import { eventually, interruptedRun, resumeNotice } from "./pluginImplementationScenarios.ts"

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
afterEach(cleanUpCommandFixtures)

/** A plan record file the person left uncommitted, which an admission refuses. */
const STRAY_RECORD = "docs/plans/0001-result/stray.md"

/** What an admission says of a plan record with an uncommitted change. */
const RECORDS_REFUSAL = "the plan records under docs/plans have uncommitted changes"

test("a refused auto-resume names its cause to the invoking conversation", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  await interruptedRun(api)
  await command(api, false)
  expect(await eventually(() => resumeNotice(api) !== undefined)).toBe(true)
  // A thrown refusal is labelled like a returned one, never as a failure.
  expect(resumeNotice(api)).toContain(
    "auto-resume refused: developer/reviewer/architect model test/chosen is unavailable",
  )
  expect(resumeNotice(api)).not.toContain("failed: refused")
  // The notice says what the kept marker does: the next load retries, and how to start it now.
  expect(resumeNotice(api)).toContain(
    `The saved run and its automatic resume are kept (2 of ${MAX_AUTO_RESUME_ATTEMPTS} reload attempts used)`,
  )
  expect(resumeNotice(api)).toContain(
    `to start it now, run /${IMPLEMENT_COMMAND_NAME} docs/plans/0001-result.`,
  )
  expect(resumeNotice(api)).not.toContain("resume it manually")
  // A refusal keeps the marker with one reload attempt spent, so a corrected plan resumes.
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toMatchObject({
    attempts: 2,
    reason: "plugin unloaded",
  })
})

test("an auto-resume refused for a defect of the plan is repaired instead of reported as refused", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  await interruptedRun(api)
  await commitBroadTouches()
  api.onRepair = () => {
    expect(runEnding(backgroundRunKey(root, RESULT_SLUG))).toBeDefined()
    return requestStop(root, RESULT_SLUG, "dashboard")
  }
  await command(api)
  const notice = await api.waitForNoticeContaining("is repairing the run of docs/plans/0001-result")
  expect(String(notice.description)).toContain("junior-task bounds")
  const report = await api.waitForReportContaining("Automatic repair stopped:")
  expect(report).toContain("refused: pending tasks exceed the junior-task bounds")
  expect(resumeNotice(api)).toBeUndefined()
  // The repair took the resume over, so no marker restarts it on the next load.
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeUndefined()
})

test("a refused implementation admission is durably recorded under its plan with the same reason", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  await interruptedRun(api)
  await writeFile(join(root, STRAY_RECORD), "uncommitted\n")
  await command(api)
  expect(await eventually(() => resumeNotice(api) !== undefined)).toBe(true)
  const directory = attemptRecordDirectory(root, RESULT_SLUG, "admissions")
  const records = readdirSync(directory)
  expect(records).toHaveLength(1)
  const record = JSON.parse(await readFile(join(directory, records[0] ?? ""), "utf8"))
  expect(record).toMatchObject({ phase: "refused" })
  expect(record.reason).toContain(RECORDS_REFUSAL)
  expect(resumeNotice(api)).toContain(record.reason)
})

test("a factory-returned auto-resume refusal names its cause once", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  await interruptedRun(api)
  const interruptedOutcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  // An uncommitted plan record makes the factory's admission return a refusal rather than throw.
  await writeFile(join(root, STRAY_RECORD), "uncommitted\n")
  await command(api)
  expect(await eventually(() => resumeNotice(api) !== undefined)).toBe(true)
  expect(resumeNotice(api)).toContain(`auto-resume refused: ${RECORDS_REFUSAL}`)
  expect(resumeNotice(api)).not.toContain("refused: refused")
  expect(backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))).toBe(interruptedOutcome)
  // A refusal keeps the marker with one reload attempt spent, so a corrected plan resumes.
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toMatchObject({
    attempts: 2,
    reason: "plugin unloaded",
  })
})

test("a stop during a resumed run's preflight is reported as the stop, not a refusal", async () => {
  await repository()
  // Once armed, the integration witness hangs in preflight under the resumed run's lock.
  const armed = join(root, ".makina/factory/hang-witness")
  const started = join(root, ".makina/factory/witness-started")
  const planPath = join(root, "docs/plans/0001-result/PLAN.md")
  const hanging = `test ! -e ${armed} || { touch ${started}; sleep 120; }; git diff --check`
  await writeFile(
    planPath,
    (await readFile(planPath, "utf8")).replace(
      /(?<head>integration-whitespace|role: architect), command: "git diff --check"/gu,
      `$<head>, command: "${hanging}"`,
    ),
  )
  await gitOk(root, ["commit", "-qam", "chore: hang the armed witness"])
  const api = new CommandSessions(() => root)
  await interruptedRun(api)
  await writeFile(armed, "")
  await command(api)
  expect(await eventually(() => existsSync(started))).toBe(true)
  await requestStop(root, RESULT_SLUG, "dashboard")
  expect(await eventually(() => resumeNotice(api) !== undefined)).toBe(true)
  expect(resumeNotice(api)).toContain(
    "auto-resume stopped safely before admission: stop requested from the dashboard",
  )
  expect(resumeNotice(api)).not.toContain("refused")
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeUndefined()
})

test("an auto-resume whose lock stays held past its budget keeps the marker and tells the conversation", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  await interruptedRun(api)
  const interruptedOutcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  const release = await acquireLock(root, RESULT_SLUG)
  try {
    await command(api, true, undefined, { setup: { autoResumeLockWait: TINY_LOCK_WAIT } })
    expect(await eventually(() => resumeNotice(api) !== undefined)).toBe(true)
    expect(resumeNotice(api)).toContain("deferred because the run lock is still held")
    // The kept marker means the next reload retries; manual resume is conditional on release.
    expect(resumeNotice(api)).toContain(
      `The saved run and its automatic resume are preserved; the next host reload retries it, or once the lock is released you can resume it manually with /${IMPLEMENT_COMMAND_NAME} docs/plans/0001-result.`,
    )
    expect(resumeNotice(api)).not.toContain("preserved; resume it manually")
    expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeDefined()
    expect(backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))).toBe(interruptedOutcome)
  } finally {
    await release()
  }
})
