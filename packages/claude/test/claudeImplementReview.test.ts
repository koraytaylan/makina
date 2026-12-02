import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { appendFile } from "node:fs/promises"
import { join } from "node:path"
import { attemptRecordDirectory } from "@makina/core/attemptRecord.ts"
import { integrationWorktreePath, loadCheckpoint } from "@makina/core/checkpoint.ts"
import { IMPLEMENT_COMMAND_NAME } from "@makina/core/commandText.ts"
import { gitOk } from "@makina/core/git.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { startMakina } from "@makina/core/plugin.ts"
import {
  deliverySettingsLines,
  REPOSITORY,
  saveReviewRun,
  TOKEN,
  TOKEN_VARIABLE,
} from "@makina/core/test/deliverySettleFixtures.ts"
import { withEnv, withStateHome } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { withFakeGithub } from "@makina/core/test/fakeGithub.ts"
import { runHostCommand } from "../src/commands.ts"
import { createClaudeHost } from "../src/host.ts"
import { engineConfig } from "./claudeLifecycleFixtures.ts"
import { SESSION_ID } from "./claudeMcpHarness.ts"
import { PLAN_RECORD, PLAN_SLUG, planRepository } from "./parityFixtures.ts"

const scratch = scratchDirectories("claude-implement-review-")
const GITHUB = { repository: REPOSITORY, token: TOKEN }
/** A remote the open look never fetches from; delivery reads only its name and URL. */
const UNFETCHED_REMOTE = "/nonexistent/acme/widgets.git"

test("/makina-implement on a plan in review answers what its request is waiting for and starts nothing", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const root = await scratch()
    await planRepository(root, true)
    await appendFile(
      join(root, ".makina", "factory.toml"),
      `${deliverySettingsLines(github).join("\n")}\n`,
    )
    await commitAll(root, "chore: deliver to the fake GitHub")
    await gitOk(root, ["remote", "add", "origin", UNFETCHED_REMOTE])
    const base = await revParse(root, "HEAD")
    const { delivery } = await saveReviewRun(github, {
      root,
      slug: PLAN_SLUG,
      planDir: PLAN_RECORD,
      base,
      head: base,
      worktree: integrationWorktreePath(root, PLAN_SLUG),
    })
    const parts = createClaudeHost(engineConfig(root, SESSION_ID))
    const outcome = await withStateHome("claude-implement-review-state-", () =>
      withEnv({ [TOKEN_VARIABLE]: TOKEN }, async () => {
        const unload = await startMakina(parts.host, { log: () => undefined })
        try {
          return await runHostCommand(
            { projectDir: root, sessionId: SESSION_ID },
            IMPLEMENT_COMMAND_NAME,
            "1",
          )
        } finally {
          await unload()
        }
      }),
    )
    expect(JSON.stringify(outcome)).toContain(
      `nothing to run: plan ${PLAN_SLUG} is in review; pull request ${delivery.url} is open`,
    )
    expect(JSON.stringify(outcome)).not.toContain(TOKEN)
    expect(existsSync(attemptRecordDirectory(root, PLAN_SLUG, "admissions"))).toBe(false)
    expect((await loadCheckpoint(root, PLAN_SLUG))?.phase).toBe("review")
  })
})
