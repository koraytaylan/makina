import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { readAutoResumeMarker } from "../src/backgroundRun.ts"
import {
  integrationWorktreePath,
  loadCheckpoint,
  planBranchName,
  saveCheckpoint,
  selfRepairIsLive,
} from "../src/checkpoint.ts"
import { createClaudeHost } from "../src/claude/host.ts"
import { gitOk } from "../src/git.ts"
import { planDirPath } from "../src/planPaths.ts"
import { startMakina } from "../src/plugin.ts"
import type { Checkpoint } from "../src/types.ts"
import { engineConfig } from "./claudeLifecycleFixtures.ts"
import { SESSION_ID } from "./claudeMcpHarness.ts"
import { withStateHome } from "./env.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("claude-host-resume-")

test("an engine that cannot drive role sessions neither marks nor locks another session's failed run", async () => {
  const root = await scratch()
  await initTestRepository(root)
  await writeFile(join(root, "README.md"), "fixture\n")
  await gitOk(root, ["add", "--", "README.md"])
  await gitOk(root, ["commit", "-qm", "test: seed repository"])
  const slug = "0001-foreign"
  const checkpoint: Checkpoint = {
    slug,
    planDir: planDirPath(root, slug),
    baseBranch: "main",
    base: (await gitOk(root, ["rev-parse", "HEAD"])).trim(),
    phase: "failed",
    planBranch: planBranchName(slug),
    integrationWorktree: integrationWorktreePath(root, slug),
    startedAt: Date.now(),
    updatedAt: Date.now(),
    tasks: {},
  }
  // Set after the literal: the foreign owner is a member write, not a fixture key the naming rule checks.
  checkpoint.invokingSessionID = "ses_opencode_other"
  await saveCheckpoint(root, checkpoint)
  const parts = createClaudeHost(engineConfig(root, SESSION_ID))
  const unload = await withStateHome("claude-host-state-", () =>
    startMakina(parts.host, { log: () => undefined }),
  )
  await unload()
  expect(readAutoResumeMarker(root, slug)).toBeUndefined()
  expect(await selfRepairIsLive(root, slug)).toBe(false)
  expect((await loadCheckpoint(root, slug))?.phase).toBe("failed")
})
