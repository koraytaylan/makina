/** A plan branch refused for host configuration stops the run for a person, and no automatic repair starts. */
import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { integrationWorktreePath, loadCheckpoint } from "@makina/core/checkpoint.ts"
import { gitOk } from "@makina/core/git.ts"
import { CommandSessions, REPAIR_ARCHITECT_TITLE, RESULT_SLUG } from "./commandSessions.ts"
import {
  cleanUpCommandFixtures,
  command,
  executeFactory,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  repository,
  root,
} from "./pluginImplementationHarness.ts"

/** What the host says when every task has landed and the final plan gates are about to start. */
const FINAL_GATES_START = "starting the final plan gates before landing"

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
  const announce = api.synthetic.bind(api)
  let committed = false
  const spy = spyOn(api, "synthetic").mockImplementation(async (input) => {
    if (!committed && JSON.stringify(input).includes(FINAL_GATES_START)) {
      committed = true
      const checkout = integrationWorktreePath(root, RESULT_SLUG)
      await writeFile(join(checkout, "opencode.json"), "{}\n")
      await gitOk(checkout, ["add", "-A", "-f"])
      await gitOk(checkout, ["commit", "-q", "-m", "test: host configuration on the plan branch"])
    }
    return announce(input)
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
