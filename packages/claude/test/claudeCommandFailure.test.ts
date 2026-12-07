import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { INIT_COMMAND_TEXT } from "@makina/core/commandText.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { MAX_COMMAND_TEXT_CHARS } from "../src/bridgeProtocol.ts"
import { command, reasonOf, repository } from "./claudeBridgeHarness.ts"

const scratch = scratchDirectories("claude-command-failure-")

test("a command that fails on the file system says what failed, not only that something did", async () => {
  const root = await repository(scratch)
  await writeFile(join(root, "blocker"), "a file where a folder is needed")
  const failed = await command(root, INIT_COMMAND_TEXT.name, "blocker/child")
  if (failed.ok) {
    throw new Error("expected a failure")
  }
  expect(reasonOf(failed)).toBe("command-failed")
  expect(failed.message).toContain("did not run: a state path is not a directory: ")
  expect(failed.message).toContain("blocker")
  expect(failed.message).not.toContain("an unexpected error occurred")
  expect(failed.message.length).toBeLessThanOrEqual(MAX_COMMAND_TEXT_CHARS)
})
