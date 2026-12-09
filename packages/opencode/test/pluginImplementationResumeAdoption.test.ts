import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  backgroundRunKey,
  backgroundRunOutcome,
  clearAutoResumeMarker,
  readAutoResumeMarker,
  writeAutoResumeMarker,
} from "@makina/core/backgroundRun.ts"
import { runLockPath } from "@makina/core/checkpoint.ts"
import { acquireLock } from "@makina/core/checkpointLock.ts"
import { IMPLEMENT_COMMAND_NAME } from "@makina/core/commandText.ts"
import { autoResumePassesSettled } from "@makina/core/supervisedRuns.ts"
import { CommandSessions, RESULT_SLUG } from "./commandSessions.ts"
import {
  cleanUpCommandFixtures,
  command,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  LOCK_HOLD_MS,
  LOCK_WAIT_ENTRY_MS,
  LONG_LOCK_WAIT,
  repository,
  root,
  TINY_LOCK_WAIT,
} from "./pluginImplementationHarness.ts"
import {
  eventually,
  interruptedRun,
  resumedOutcome,
  resumeNotice,
} from "./pluginImplementationScenarios.ts"

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
afterEach(cleanUpCommandFixtures)

test("an unload during an auto-resume lock retry delay ends the wait at once and keeps the marker", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  await interruptedRun(api)
  const release = await acquireLock(root, RESULT_SLUG)
  try {
    const { dispose } = await command(api, true, undefined, {
      setup: { autoResumeLockWait: LONG_LOCK_WAIT },
    })
    await new Promise((resolve) => setTimeout(resolve, LOCK_WAIT_ENTRY_MS))
    // The unload settles only after the held resume ends, so a delay that ignored
    // the abort would hold it for the whole retry delay and time the test out.
    await dispose()
    expect(resumeNotice(api)).toBeUndefined()
    expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeDefined()
  } finally {
    await release()
  }
})

test("a run lock that cannot be read defers the resume, keeps its marker and tells the conversation which lock to repair", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  await interruptedRun(api)
  // A directory where the lock file belongs fails its read with EISDIR, so its owner cannot be judged.
  await mkdir(runLockPath(root, RESULT_SLUG))
  await command(api, true, undefined, { setup: { autoResumeLockWait: TINY_LOCK_WAIT } })
  await autoResumePassesSettled()
  const notice = resumeNotice(api)
  expect(notice).toContain("auto-resume deferred because the run lock could not be read (EISDIR")
  // Nothing is known to hold such a lock and nothing releases it, so the notice names the lock to repair.
  expect(notice).not.toContain("still held")
  expect(notice).not.toContain("released")
  expect(notice).toContain(`repair or remove ${runLockPath(root, RESULT_SLUG)}`)
  expect(notice).toContain(`/${IMPLEMENT_COMMAND_NAME} docs/plans/0001-result`)
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeDefined()
})

test("a failed auto-resume names its cause to the invoking conversation", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  await interruptedRun(api)
  // A host catalog outage makes the resumed admission throw a failure, not a refusal.
  await command(api, true, () => Promise.reject(new Error("catalog offline")))
  expect(await eventually(() => resumeNotice(api) !== undefined)).toBe(true)
  expect(resumeNotice(api)).toContain(
    "auto-resume failed: model catalog lookup failed: catalog offline",
  )
  expect(resumeNotice(api)).toContain(`/${IMPLEMENT_COMMAND_NAME} docs/plans/0001-result`)
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeUndefined()
})

test("an exhausted auto-resume budget notifies the invoking conversation", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  await interruptedRun(api)
  writeAutoResumeMarker(root, RESULT_SLUG, { at: Date.now(), attempts: 3, reason: "test" })
  await command(api)
  expect(await eventually(() => resumeNotice(api) !== undefined)).toBe(true)
  expect(resumeNotice(api)).toContain("auto-resume skipped after 3 host reload attempts")
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeUndefined()
})

test("a malformed saved checkpoint clears its auto-resume marker instead of retrying forever", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  await mkdir(join(root, ".makina/factory", RESULT_SLUG), { recursive: true })
  await writeFile(join(root, ".makina/factory", RESULT_SLUG, "state.json"), "{")
  writeAutoResumeMarker(root, RESULT_SLUG, { at: Date.now(), attempts: 0, reason: "test" })
  await command(api)
  expect(await eventually(() => readAutoResumeMarker(root, RESULT_SLUG) === undefined)).toBe(true)
  expect(api.children).toEqual([])
})

test("an unreadable saved checkpoint keeps its auto-resume marker and logs its cause", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  // A directory where the checkpoint file belongs fails its read with EISDIR, which is not a missing record.
  await mkdir(join(root, ".makina/factory", RESULT_SLUG, "state.json"), { recursive: true })
  writeAutoResumeMarker(root, RESULT_SLUG, { at: Date.now(), attempts: 0, reason: "test" })
  const lines: string[] = []
  await command(api, true, undefined, { setup: { log: (line) => lines.push(line) } })
  expect(
    await eventually(() =>
      lines.some((line) => line.startsWith(`makina auto-resume for ${RESULT_SLUG} failed`)),
    ),
  ).toBe(true)
  expect(lines.find((line) => line.includes("failed"))).toContain("EISDIR")
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeDefined()
  expect(api.children).toEqual([])
})

test("a resume held by the run lock logs an unreadable checkpoint's cause and keeps its marker", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  await interruptedRun(api)
  const checkpoint = join(root, ".makina/factory", RESULT_SLUG, "state.json")
  // The invoking session lookup runs after the resume read the checkpoint and before the held notice rereads it.
  const lookup = api.get.bind(api)
  let swapped = false
  api.get = async (input, options) => {
    if (!swapped && input.sessionID === "parent") {
      swapped = true
      await rm(checkpoint)
      await mkdir(checkpoint)
    }
    return lookup(input, options)
  }
  const release = await acquireLock(root, RESULT_SLUG)
  const lines: string[] = []
  try {
    await command(api, true, undefined, {
      setup: { autoResumeLockWait: TINY_LOCK_WAIT, log: (line) => lines.push(line) },
    })
    expect(
      await eventually(() =>
        lines.some((line) => line.includes("its checkpoint could not be read")),
      ),
    ).toBe(true)
    const notice = lines.find((line) => line.includes("its checkpoint could not be read")) ?? ""
    expect(notice).toContain("deferred because the run lock is still held")
    expect(notice).toContain("EISDIR")
    expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeDefined()
  } finally {
    await release()
  }
})

test("a host opened in a checkout subdirectory auto-resumes the run saved at the repository root", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  await interruptedRun(api)
  const interruptedOutcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  // The invoking conversation lives in that subdirectory, so its location adopts the run.
  api.locate("parent", join(root, "src"))
  await command(api, true, undefined, { directory: join(root, "src") })
  const resumed = await resumedOutcome(interruptedOutcome)
  expect(resumed).toBeDefined()
  expect(await resumed).toContain("completed: plan 0001-result")
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeUndefined()
})

test("only the invoking conversation's location adopts an interrupted run, not a task worktree's", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  await interruptedRun(api)
  const interruptedOutcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  // A worktree location's instance would be evicted once its task lands, unloading the run again.
  const worktree = join(root, ".makina/factory", RESULT_SLUG, "wt/result")
  await mkdir(worktree, { recursive: true })
  await command(api, true, undefined, { directory: worktree })
  await new Promise((resolve) => setTimeout(resolve, LOCK_HOLD_MS))
  expect(backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))).toBe(interruptedOutcome)
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeDefined()
  expect(resumeNotice(api)).toBeUndefined()
  await command(api)
  const resumed = await resumedOutcome(interruptedOutcome)
  expect(await resumed).toContain("completed: plan 0001-result")
})

test("a marked run whose engine died before recording the unload's stop is resumed", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  await interruptedRun(api)
  const interruptedOutcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  const statePath = join(root, ".makina/factory", RESULT_SLUG, "state.json")
  const state = await Bun.file(statePath).json()
  await writeFile(statePath, JSON.stringify({ ...state, phase: "running", stopReason: undefined }))
  await command(api)
  expect(await resumedOutcome(interruptedOutcome)).toContain("completed: plan 0001-result")
})

test("a plugin load ignores saved runs that no unload marked for resume", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  await interruptedRun(api)
  clearAutoResumeMarker(root, RESULT_SLUG)
  const lines: string[] = []
  await command(api, true, undefined, { setup: { log: (line) => lines.push(line) } })
  await new Promise((resolve) => setTimeout(resolve, LOCK_HOLD_MS))
  expect(lines.filter((line) => line.includes("auto-resume"))).toEqual([])
  expect(resumeNotice(api)).toBeUndefined()
})

test("a factory worktree does not adopt an interrupted run whose invoking session cannot be read", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  await interruptedRun(api)
  const interruptedOutcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  api.failParentLookup = true
  const worktree = join(root, ".makina/factory", RESULT_SLUG, "wt/result")
  await mkdir(worktree, { recursive: true })
  await command(api, true, undefined, { directory: worktree })
  await new Promise((resolve) => setTimeout(resolve, LOCK_HOLD_MS))
  expect(backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))).toBe(interruptedOutcome)
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeDefined()
  expect(resumeNotice(api)).toBeUndefined()
})

test("a subdirectory of the checkout root adopts an interrupted run whose invoking session was deleted and names that loss", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  await interruptedRun(api)
  const interruptedOutcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  api.parentDeleted = true
  await command(api, true, undefined, { directory: join(root, "src") })
  // The deleted session is adopted here, then the resumed run's own lookup fails and its notice names the loss.
  expect(await eventually(() => resumeNotice(api) !== undefined)).toBe(true)
  expect(resumeNotice(api)).toContain("Session.NotFoundError: parent")
  expect(backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))).toBe(interruptedOutcome)
})

test("a subdirectory of the checkout root does not adopt an interrupted run when the invoking session lookup fails for another reason", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  await interruptedRun(api)
  const interruptedOutcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  api.failParentLookup = true
  const lines: string[] = []
  await command(api, true, undefined, {
    directory: join(root, "src"),
    setup: { log: (line) => lines.push(line) },
  })
  const failure = `makina auto-resume for ${RESULT_SLUG} failed`
  expect(await eventually(() => lines.some((line) => line.startsWith(failure)))).toBe(true)
  expect(lines.find((line) => line.startsWith(failure))).toContain(
    "host session lookup unavailable",
  )
  await new Promise((resolve) => setTimeout(resolve, LOCK_HOLD_MS))
  // A lookup failure is not a deleted session: the subdirectory instance leaves the run and its marker alone.
  expect(backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))).toBe(interruptedOutcome)
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeDefined()
  expect(resumeNotice(api)).toBeUndefined()
})
