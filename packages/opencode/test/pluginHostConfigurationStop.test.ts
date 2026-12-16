/** A plan branch refused for host configuration stops the run for a person, and no automatic repair starts. */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { integrationWorktreePath, loadCheckpoint } from "@makina/core/checkpoint.ts"
import { gitOk } from "@makina/core/git.ts"
import { CommandSessions, REPAIR_ARCHITECT_TITLE, RESULT_SLUG } from "./commandSessions.ts"
import { beforeFinalGates } from "./factoryE2eCorrectionHelpers.ts"
import {
  cleanUpCommandFixtures,
  command,
  executeFactory,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  repository,
  root,
} from "./pluginImplementationHarness.ts"

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
afterEach(cleanUpCommandFixtures)

test("a plan branch refused for host configuration settles stopped and is never repaired automatically", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { tool } = await command(api)
  let repairs = 0
  api.onRepair = () => {
    repairs += 1
  }
  let committed = false
  const spy = await beforeFinalGates(async () => {
    const checkout = integrationWorktreePath(root, RESULT_SLUG)
    await writeFile(join(checkout, "opencode.json"), "{}\n")
    await gitOk(checkout, ["add", "-A", "-f"])
    await gitOk(checkout, ["commit", "-q", "-m", "test: host configuration on the plan branch"])
    committed = true
  })
  let report: string
  try {
    report = await executeFactory(tool)
  } finally {
    spy.mockRestore()
  }
  expect(committed).toBe(true)
  expect(report).toStartWith("stopped safely before the final plan gates")
  expect(report).toContain("opencode.json is host configuration")
  const saved = await loadCheckpoint(root, RESULT_SLUG)
  expect(saved?.phase).toBe("stopped")
  // A failed run is announced as repaired before any report; this one reported with no repair begun.
  expect(
    api.notices.some((notice) => String(notice.description).includes("is repairing the run")),
  ).toBe(false)
  expect(repairs).toBe(0)
  expect(api.children.some((child) => String(child.title).startsWith(REPAIR_ARCHITECT_TITLE))).toBe(
    false,
  )
})
