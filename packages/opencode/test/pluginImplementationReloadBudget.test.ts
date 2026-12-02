import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { cp, readFile, rm, utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  backgroundRunKey,
  backgroundRunOutcome,
  readAutoResumeMarker,
} from "@makina/core/backgroundRun.ts"
import { acquireLock, LOCK_STALE_MS } from "@makina/core/checkpointLock.ts"
import { requestStop } from "@makina/core/checkpointStop.ts"
import { IMPLEMENT_COMMAND_NAME } from "@makina/core/commandText.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { gitOk } from "@makina/core/git.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { MAX_AUTO_RESUME_ATTEMPTS } from "@makina/core/pluginContract.ts"
import { bindVerification, clearVerification } from "@makina/core/verification.ts"
import type { ToolContext } from "@opencode/plugin/promise/tool"
import { CommandSessions, RESULT_SLUG } from "./commandSessions.ts"
import {
  cleanUpCommandFixtures,
  command,
  executeFactory,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  LOCK_HOLD_MS,
  repository,
  root,
  STALE_LOCK_MARGIN_MS,
} from "./pluginImplementationHarness.ts"
import {
  admissionTrace,
  eventually,
  factoryReports,
  interruptedRun,
  notAdmitted,
  resumedOutcome,
  resumeNotice,
  unloadFixtureRun,
} from "./pluginImplementationScenarios.ts"

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
afterEach(cleanUpCommandFixtures)

/** Reload the plugin, let it auto-resume the run, and return that run's report and the next marker count. */
async function reloadInterruptedAgain(
  api: CommandSessions,
): Promise<{ report: string | undefined; attempts: number | undefined }> {
  const previous = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  await command(api)
  const report = await await resumedOutcome(previous)
  return { report, attempts: readAutoResumeMarker(root, RESULT_SLUG)?.attempts }
}

/** Unload two auto-resumed runs in turn, leaving the reload budget one attempt short of spent. */
async function spendAllButOneReload(api: CommandSessions): Promise<void> {
  await interruptedRun(api)
  // Each resumed run is unloaded again; the factory clears the marker on admission every time.
  api.onDevelop = unloadFixtureRun
  const second = await reloadInterruptedAgain(api)
  if (
    !second.report?.includes("reason: interrupted: plugin unloaded") ||
    second.attempts !== MAX_AUTO_RESUME_ATTEMPTS - 1
  ) {
    throw new Error(`expected a second unload interruption, got: ${JSON.stringify(second)}`)
  }
}

test("a run interrupted by every host reload delivers one final report once the attempt budget is spent", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  await spendAllButOneReload(api)
  const third = await reloadInterruptedAgain(api)
  api.onDevelop = undefined
  expect(third.report).toContain("reason: interrupted: plugin unloaded")
  // The delivered final report carries the manual resume, so no skipped notice follows it.
  expect(await eventually(() => readAutoResumeMarker(root, RESULT_SLUG) === undefined)).toBe(true)
  expect(factoryReports(api)).toHaveLength(1)
  expect(factoryReports(api)[0]).toContain(`resume with /${IMPLEMENT_COMMAND_NAME} ${RESULT_SLUG}`)
  const exhausted = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  await command(api)
  await new Promise((resolve) => setTimeout(resolve, LOCK_HOLD_MS))
  expect(resumeNotice(api)).toBeUndefined()
  expect(api.reports.filter((text) => text.includes("[makina final report"))).toHaveLength(1)
  expect(backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))).toBe(exhausted)
})

test("a failed final report after the last reload keeps the marker so the next instance reports the skip", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  await spendAllButOneReload(api)
  // The host is unloading, so the exhausted run's final report cannot be admitted.
  api.onDevelop = () => {
    api.failAdmission = true
    unloadFixtureRun()
  }
  const third = await reloadInterruptedAgain(api)
  api.onDevelop = undefined
  expect(third.report).toContain("reason: interrupted: plugin unloaded")
  expect(await eventually(() => factoryReports(api).length === 1)).toBe(true)
  expect(readAutoResumeMarker(root, RESULT_SLUG)?.attempts).toBe(MAX_AUTO_RESUME_ATTEMPTS)
  api.failAdmission = false
  const exhausted = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  await command(api)
  expect(await eventually(() => resumeNotice(api) !== undefined)).toBe(true)
  expect(resumeNotice(api)).toContain(
    `auto-resume skipped after ${MAX_AUTO_RESUME_ATTEMPTS} host reload attempts`,
  )
  expect(backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))).toBe(exhausted)
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeUndefined()
})

test("auto-resume waits for a predecessor's run lock and starts once it is released", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  await interruptedRun(api)
  const interruptedOutcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  const release = await acquireLock(root, RESULT_SLUG)
  let released = false
  try {
    await command(api)
    await new Promise((resolve) => setTimeout(resolve, LOCK_HOLD_MS))
    expect(backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))).toBe(interruptedOutcome)
    expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeDefined()
    await release()
    released = true
    const resumed = await resumedOutcome(interruptedOutcome)
    expect(resumed).toBeDefined()
    expect(await resumed).toContain("completed: plan 0001-result")
    expect(resumeNotice(api)).toBeUndefined()
  } finally {
    if (!released) {
      await release()
    }
  }
})

test("a stop requested while the unloaded predecessor drains cancels its auto-resume", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  await interruptedRun(api)
  const interruptedOutcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  const children = api.children.length
  // The predecessor still holds its live lock while unwinding, so the stop is accepted.
  const release = await acquireLock(root, RESULT_SLUG)
  let released = false
  try {
    await command(api)
    await requestStop(root, RESULT_SLUG, "dashboard")
    await new Promise((resolve) => setTimeout(resolve, LOCK_HOLD_MS))
    expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeDefined()
    await release()
    released = true
    expect(await eventually(() => resumeNotice(api) !== undefined)).toBe(true)
    expect(resumeNotice(api)).toContain(
      "auto-resume skipped because a stop was requested while the unloaded run was stopping",
    )
    expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeUndefined()
    expect(backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))).toBe(interruptedOutcome)
    const state = await Bun.file(join(root, ".makina/factory", RESULT_SLUG, "state.json")).json()
    expect(state.phase).toBe("stopped")
    expect(api.children).toHaveLength(children)
  } finally {
    if (!released) {
      await release()
    }
  }
})

test("auto-resume retries a stale lock whose owner is unreadable instead of clearing the marker", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  await interruptedRun(api)
  const interruptedOutcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  const lock = join(root, ".makina/factory", RESULT_SLUG, "run.lock")
  await writeFile(lock, "not a lock owner")
  const stale = new Date(Date.now() - LOCK_STALE_MS - STALE_LOCK_MARGIN_MS)
  await utimes(lock, stale, stale)
  await command(api)
  await new Promise((resolve) => setTimeout(resolve, LOCK_HOLD_MS))
  // An indeterminate owner is a held lock: the marker survives and nothing reports failure.
  expect(backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))).toBe(interruptedOutcome)
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeDefined()
  expect(resumeNotice(api)).toBeUndefined()
  await rm(lock)
  const resumed = await resumedOutcome(interruptedOutcome)
  expect(resumed).toBeDefined()
  expect(await resumed).toContain("completed: plan 0001-result")
  expect(resumeNotice(api)).toBeUndefined()
})

test("auto-resume judges the checkpoint only after a still-running predecessor releases its lock", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  await interruptedRun(api)
  const interruptedOutcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  const statePath = join(root, ".makina/factory", RESULT_SLUG, "state.json")
  const stopped = await readFile(statePath, "utf8")
  // The predecessor still holds its lock and has not yet saved its stopped checkpoint.
  const running = JSON.parse(stopped) as Record<string, unknown>
  running.phase = "running"
  // JSON.stringify drops the undefined reason, as an unstopped checkpoint has none.
  running.stopReason = undefined
  await writeFile(statePath, JSON.stringify(running))
  const release = await acquireLock(root, RESULT_SLUG)
  let released = false
  try {
    await command(api)
    await new Promise((resolve) => setTimeout(resolve, LOCK_HOLD_MS))
    expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeDefined()
    expect(backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))).toBe(interruptedOutcome)
    // The predecessor finishes unwinding: it saves the stopped checkpoint, then releases.
    await writeFile(statePath, stopped)
    await release()
    released = true
    const resumed = await resumedOutcome(interruptedOutcome)
    expect(resumed).toBeDefined()
    expect(await resumed).toContain("completed: plan 0001-result")
    expect(resumeNotice(api)).toBeUndefined()
  } finally {
    if (!released) {
      await release()
    }
  }
})

test("unload keeps the worker raw-shell restriction until its aborted run has drained", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const plugin = await command(api)
  const worker = "restricted-worker"
  let disposing: Promise<void> | undefined
  let releaseRole = (): void => undefined
  const roleHeld = new Promise<void>((resolve) => {
    releaseRole = resolve
  })
  api.onDevelop = () => {
    api.onDevelop = undefined
    bindVerification(worker, root, [], false)
    // Role cleanup cannot confirm its interrupts, so the aborted run stays unsettled.
    api.heldInterrupts = roleHeld
    disposing = plugin.dispose()
  }
  try {
    const started = await plugin.tool.execute({ plan: "1" }, {
      [SESSION_ID_FIELD]: "parent",
      signal: new AbortController().signal,
      progress: () => Promise.resolve(),
    } as unknown as ToolContext)
    expect(String(started.content)).toStartWith("Makina implementation started")
    const outcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
    if (!outcome) {
      throw new Error("background factory outcome is missing")
    }
    let settled = false
    const settle = (): void => {
      settled = true
    }
    outcome.then(settle, settle)
    expect(await eventually(() => disposing !== undefined)).toBe(true)
    // The aborted run cannot settle while its role interrupts are held, so unload is draining.
    await new Promise((resolve) => setTimeout(resolve, LOCK_HOLD_MS))
    expect(settled).toBe(false)
    await expect(plugin.shell(worker, "echo unrestricted")).rejects.toThrow(
      "factory workers cannot run raw shell; use makina_verify for an approved lightweight check",
    )
    releaseRole()
    await disposing
    expect(settled).toBe(true)
    // Only after the drain are the session hooks, and so the wrapper, released.
    expect((await plugin.shell(worker, "echo unrestricted")).content).toBe("unrestricted\n")
  } finally {
    releaseRole()
    clearVerification(worker)
  }
})

test("the implementation tool refuses an in-repository directory that is not a published plan", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { tool } = await command(api)
  await cp(join(root, "docs/plans/0001-result"), join(root, "drafts/0001-result"), {
    recursive: true,
  })
  await cp(join(root, "docs/plans/0001-result"), join(root, "docs/plans/odd plan"), {
    recursive: true,
  })
  await commitAll(root, "chore: unpublished copies")
  const before = await gitOk(root, ["rev-parse", "HEAD"])
  const refusal =
    "Makina factory refused to start: implementation requires the published plan under docs/plans"
  const reports = await Promise.all(
    ["drafts/0001-result", "docs/plans/odd plan"].map((plan) =>
      executeFactory(tool, { input: { plan } }),
    ),
  )
  expect(reports).toEqual([refusal, refusal])
  expect(await admissionTrace(api)).toEqual(notAdmitted(before))
})
