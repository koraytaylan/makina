import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { readAutoResumeMarker } from "../src/backgroundRun.ts"
import { loadCheckpoint, saveCheckpoint, selfRepairIsLive } from "../src/checkpoint.ts"
import { createClaudeHost } from "../src/claude/host.ts"
import { gitOk } from "../src/git.ts"
import { startMakina } from "../src/plugin.ts"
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
  await saveCheckpoint(root, {
    slug,
    planDir: `docs/plans/${slug}`,
    baseBranch: "main",
    base: (await gitOk(root, ["rev-parse", "HEAD"])).trim(),
    phase: "failed",
    planBranch: `plan/${slug}`,
    integrationWorktree: join(root, `.makina/factory/${slug}/wt/plan`),
    startedAt: Date.now(),
    updatedAt: Date.now(),
    tasks: {},
    invokingSessionID: "ses_opencode_other",
  })
  const parts = createClaudeHost(engineConfig(root, SESSION_ID))
  const unload = await withStateHome("claude-host-state-", () =>
    startMakina(parts.host, { log: () => undefined }),
  )
  await unload()
  expect(readAutoResumeMarker(root, slug)).toBeUndefined()
  expect(await selfRepairIsLive(root, slug)).toBe(false)
  expect((await loadCheckpoint(root, slug))?.phase).toBe("failed")
})
