import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { readAutoResumeMarker, UNLOAD_REASON, writeAutoResumeMarker } from "../src/backgroundRun.ts"
import {
  integrationWorktreePath,
  loadCheckpoint,
  planBranchName,
  saveCheckpoint,
  selfRepairIsLive,
} from "../src/checkpoint.ts"
import { createClaudeHost } from "../src/claude/host.ts"
import { startClaudeServer } from "../src/claude/lifecycle.ts"
import type { RoleSupervisor } from "../src/claude/roleProcesses.ts"
import { gitOk } from "../src/git.ts"
import { planDirPath } from "../src/planPaths.ts"
import { startMakina } from "../src/plugin.ts"
import type { Checkpoint } from "../src/types.ts"
import { engineConfig, serveUntilAborted, WAIT_LABEL } from "./claudeLifecycleFixtures.ts"
import { framedInput, SESSION_ID } from "./claudeMcpHarness.ts"
import {
  eventQueue,
  fakeRoles,
  LABEL,
  POLL,
  recordingHost,
  savedRun,
  supervisorOver,
} from "./claudeRoleLifecycleFixtures.ts"
import { withStateHome } from "./env.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { pollUntil, within } from "./timing.ts"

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
    startMakina({ ...parts.host, resumesSavedRuns: false }, { log: () => undefined }),
  )
  await unload()
  expect(readAutoResumeMarker(root, slug)).toBeUndefined()
  expect(await selfRepairIsLive(root, slug)).toBe(false)
  expect((await loadCheckpoint(root, slug))?.phase).toBe("failed")
})

/** A role supervisor when `enabled` (a role driver exists), or undefined when this engine drives no roles. */
function roleDriver(enabled: boolean): RoleSupervisor | undefined {
  if (!enabled) {
    return undefined
  }
  return supervisorOver(fakeRoles().create)
}

/** A load over `root` with a recording host, stopped once `ready` holds or after its budget. */
async function loadedOver(
  root: string,
  calls: string[],
  roles: boolean,
  ready: () => boolean,
): Promise<void> {
  const lifecycle = await within(
    startClaudeServer(engineConfig(root, SESSION_ID), eventQueue([]), {
      createHost: recordingHost(calls),
      serve: serveUntilAborted(),
      roles: roleDriver(roles),
    }),
    WAIT_LABEL,
  )
  const controller = new AbortController()
  const running = lifecycle.run(framedInput([]), () => undefined, controller.signal)
  await pollUntil(ready, POLL)
  controller.abort()
  await within(running, LABEL)
}

test("a failed run this session owns is adopted on load when the engine has a role driver", async () => {
  const root = await scratch()
  await savedRun(root, "0001-adopted", "failed", SESSION_ID)
  const adopted: string[] = []
  await withStateHome("claude-host-adoption-", () =>
    loadedOver(root, adopted, true, () => adopted.length > 0),
  )
  expect(adopted.length).toBeGreaterThan(0)
})

test("a failed run is not adopted on load when the engine has no role driver", async () => {
  const root = await scratch()
  await savedRun(root, "0001-unadopted", "failed", SESSION_ID)
  const unadopted: string[] = []
  await withStateHome("claude-host-no-adoption-", () =>
    loadedOver(root, unadopted, false, () => false),
  )
  expect(unadopted).toEqual([])
})

test("the auto-resume marker of an unloaded run is read on load and cleared once its resume is judged", async () => {
  const root = await scratch()
  const slug = "0001-marked"
  await savedRun(root, slug, "stopped", SESSION_ID)
  await writeAutoResumeMarker(root, slug, { at: Date.now(), attempts: 1, reason: UNLOAD_REASON })
  const calls: string[] = []
  await withStateHome("claude-host-marker-", () =>
    loadedOver(
      root,
      calls,
      true,
      () => calls.length > 0 && readAutoResumeMarker(root, slug) === undefined,
    ),
  )
  expect(calls.length).toBeGreaterThan(0)
  expect(readAutoResumeMarker(root, slug)).toBeUndefined()
})
