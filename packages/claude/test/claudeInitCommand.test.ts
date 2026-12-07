import { expect, test } from "bun:test"
import { INIT_COMMAND_TEXT } from "@makina/core/commandText.ts"
import { scratchDirectories, sh } from "@makina/core/test/execution.ts"
import { pinHermeticGitIdentity } from "@makina/core/test/init.ts"
import { DEFAULT_BASE_BRANCH } from "@makina/core/types.ts"
import { command, reasonOf, textOf } from "./claudeBridgeHarness.ts"

pinHermeticGitIdentity()

const scratch = scratchDirectories("claude-init-command-")

test(`/${INIT_COMMAND_TEXT.name} takes its answers as flags: a tracker source writes settings and commits nothing, and a wrong flag is refused`, async () => {
  const root = await scratch()
  await sh(root, `git init -q -b ${DEFAULT_BASE_BRANCH}`)
  const flags =
    '--source jira --approve manual --site "https://example.atlassian.net" --email-env JIRA_EMAIL --token-env JIRA_TOKEN --jql "project = ABC" --skip-check'
  const text = textOf(await command(root, INIT_COMMAND_TEXT.name, flags))
  expect(text).toContain("nothing committed")
  expect(text).toContain("work from jira")
  expect((await sh(root, "git rev-list --count HEAD")).output.trim()).toBe("1")
  expect(reasonOf(await command(root, INIT_COMMAND_TEXT.name, "--sauce jira"))).toBe(
    "command-failed",
  )
})
