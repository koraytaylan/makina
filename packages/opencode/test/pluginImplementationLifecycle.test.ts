import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { cp, rm, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  backgroundRunKey,
  backgroundRunOutcome,
  readAutoResumeMarker,
} from "@makina/core/backgroundRun.ts"
import { acquireLock } from "@makina/core/checkpointLock.ts"
import { gitOk } from "@makina/core/git.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { CommandSessions, RESULT_SLUG } from "./commandSessions.ts"
import {
  cleanUpCommandFixtures,
  command,
  executeFactory,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  LOCK_HOLD_MS,
  repository,
  root,
} from "./pluginImplementationHarness.ts"
import { interruptedRun, resumeNotice } from "./pluginImplementationScenarios.ts"

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
afterEach(cleanUpCommandFixtures)

test("a symlinked published plan entry is not refused as unpublished", async () => {
  await repository()
  const published = join(root, "docs/plans/0001-result")
  await cp(published, join(root, "store/0001-result"), { recursive: true })
  await rm(published, { recursive: true })
  await symlink("../../store/0001-result", published)
  await commitAll(root, "chore: link the published plan")
  const api = new CommandSessions(() => root)
  const { tool } = await command(api)
  expect(await executeFactory(tool)).not.toContain("requires the published plan")
})

test("another plugin instance's unload leaves this instance's background run running", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const other = await command(api)
  // Set up last, so the role task tool the fake sessions call belongs to this instance.
  const { tool } = await command(api)
  let unloadingOther: Promise<void> | undefined
  api.onDevelop = () => {
    unloadingOther = other.dispose()
  }
  expect(await executeFactory(tool)).toContain("completed: plan 0001-result")
  expect(unloadingOther).toBeDefined()
  await unloadingOther
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeUndefined()
  const state = await Bun.file(join(root, ".makina/factory/0001-result/state.json")).json()
  expect(state.phase).toBe("landed")
})

test("an unloaded plugin abandons a pending lock wait and keeps the marker", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  await interruptedRun(api)
  const interruptedOutcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  const release = await acquireLock(root, RESULT_SLUG)
  try {
    const { dispose } = await command(api)
    await new Promise((resolve) => setTimeout(resolve, LOCK_HOLD_MS))
    await dispose()
  } finally {
    await release()
  }
  await new Promise((resolve) => setTimeout(resolve, LOCK_HOLD_MS))
  // Any resumed start would replace the interrupted run as the plan's recorded outcome.
  expect(backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))).toBe(interruptedOutcome)
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toBeDefined()
  expect(resumeNotice(api)).toBeUndefined()
})

test("a model catalog outage refuses the run without claiming the model is unavailable", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const before = await gitOk(root, ["rev-parse", "HEAD"])
  const { tool } = await command(api, true, () => Promise.reject(new Error("catalog offline")))
  const report = await executeFactory(tool)
  expect(report).toContain("model catalog lookup failed: catalog offline")
  expect(report).not.toContain("is unavailable")
  expect(api.children).toEqual([])
  expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(before)
})

test("the verified final report is delivered as a framed message after the run settles", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { tool } = await command(api)
  expect(await executeFactory(tool)).toContain("completed: plan 0001-result")
  const report = await api.waitForReport()
  expect(report).toContain("[makina final report")
  expect(report).toContain("completed: plan 0001-result")
})

test("a refusal the factory returns reads like a thrown start refusal", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { tool } = await command(api)
  // An uncommitted plan record makes the factory's structural precheck return a refusal rather than throw.
  await writeFile(join(root, "docs/plans/0001-result/stray.md"), "uncommitted\n")
  const report = await executeFactory(tool)
  expect(report).toStartWith(
    "Makina factory refused to start: the plan records under docs/plans have uncommitted changes",
  )
  expect(report).not.toContain("refused: ")
  expect(report).not.toContain("Makina factory report for")
  expect(api.children).toEqual([])
})

test("an existing run lock refuses a second tool execution without disturbing its owner", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { tool } = await command(api)
  const release = await acquireLock(root, "0001-result")
  try {
    expect(await executeFactory(tool)).toContain("Makina factory refused to start:")
    expect(api.children).toEqual([])
    expect(await Bun.file(join(root, ".makina/factory/0001-result/run.lock")).exists()).toBe(true)
  } finally {
    await release()
  }
})
