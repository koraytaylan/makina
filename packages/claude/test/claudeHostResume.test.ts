import { expect, test } from "bun:test"
import { mkdir, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  readAutoResumeMarker,
  SELF_REPAIR_REASON,
  UNLOAD_REASON,
  writeAutoResumeMarker,
} from "@makina/core/backgroundRun.ts"
import {
  integrationWorktreePath,
  loadCheckpoint,
  planBranchName,
  saveCheckpoint,
  slugDir,
} from "@makina/core/checkpoint.ts"
import { selfRepairIsLive } from "@makina/core/checkpointLock.ts"
import { stopRequestReason } from "@makina/core/checkpointStop.ts"
import type { Checkpoint } from "@makina/core/checkpointTypes.ts"
import { interruptedCause } from "@makina/core/factoryStop.ts"
import { gitOk } from "@makina/core/git.ts"
import { planDirPath } from "@makina/core/planPaths.ts"
import { startMakina } from "@makina/core/plugin.ts"
import { MAX_AUTO_RESUME_ATTEMPTS } from "@makina/core/pluginContract.ts"
import type { SessionApi } from "@makina/core/sessions.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { initTestRepository, scratchDirectories } from "@makina/core/test/execution.ts"
import { pollUntil, within } from "@makina/core/test/timing.ts"
import type { CreateClaudeHost } from "../src/contract.ts"
import { createClaudeHost } from "../src/host.ts"
import { startClaudeServer } from "../src/lifecycle.ts"
import type { RoleSupervisor } from "../src/roleProcesses.ts"
import { notThisSession } from "../src/sessionErrors.ts"
import { engineConfig, serveUntilAborted, WAIT_LABEL } from "./claudeLifecycleFixtures.ts"
import { locatingRecordingHost } from "./claudeLocatingHost.ts"
import { SESSION_ID } from "./claudeMcpHarness.ts"
import {
  eventQueue,
  fakeRoles,
  LABEL,
  POLL,
  recordingHost,
  savedRun,
  supervisorOver,
} from "./claudeRoleLifecycleFixtures.ts"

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

/**
 * A session API that knows one live session, as the Claude Code engine does: any other session id is
 * refused, and every prompt the live session receives is recorded by its text.
 */
function liveSessionApi(
  live: string,
  directory: string,
  prompts: string[],
  refused: string[],
): SessionApi {
  const notThis = (): Promise<never> => Promise.reject(notThisSession())
  return {
    get: (input: Parameters<SessionApi["get"]>[0]) => {
      if (input.sessionID !== live) {
        return notThis()
      }
      return Promise.resolve({ id: live, directory })
    },
    prompt: (input: Parameters<SessionApi["prompt"]>[0]) => {
      if (input.sessionID !== live) {
        refused.push(input.sessionID)
        return notThis()
      }
      prompts.push(input.text)
      return Promise.resolve(undefined)
    },
  } as unknown as SessionApi
}

/** A host whose session API knows only {@link SESSION_ID}, recording its prompts and the sessions it refused. */
function liveHost(root: string, prompts: string[], refused: string[]): CreateClaudeHost {
  return (config) => {
    const parts = createClaudeHost(config)
    return {
      ...parts,
      host: {
        ...parts.host,
        sessions: {
          api: liveSessionApi(SESSION_ID, root, prompts, refused),
          dispose: () => Promise.resolve(),
        },
      },
    }
  }
}

/** A role supervisor when `enabled` (a role driver exists), or undefined when this engine drives no roles. */
function roleDriver(enabled: boolean): RoleSupervisor | undefined {
  if (!enabled) {
    return undefined
  }
  return supervisorOver(fakeRoles().create)
}

/** A load over `root` with the given host, unloaded once `ready` holds or after its budget. */
async function loadedOver(
  root: string,
  createHost: CreateClaudeHost,
  roles: boolean,
  ready: () => boolean,
): Promise<void> {
  const lifecycle = await within(
    startClaudeServer(engineConfig(root, SESSION_ID), eventQueue([]), {
      createHost,
      serve: serveUntilAborted(),
      roles: roleDriver(roles),
    }),
    WAIT_LABEL,
  )
  await pollUntil(ready, POLL)
  await within(lifecycle.unload(), LABEL)
}

test("a failed run this session owns is adopted on load when the engine has a role driver", async () => {
  const root = await scratch()
  await savedRun(root, "0001-adopted", "failed", SESSION_ID)
  const adopted: string[] = []
  await withStateHome("claude-host-adoption-", () =>
    loadedOver(root, recordingHost(adopted), true, () => adopted.length > 0),
  )
  expect(adopted.length).toBeGreaterThan(0)
})

test("a failed run is not adopted on load when the engine has no role driver", async () => {
  const root = await scratch()
  await savedRun(root, "0001-unadopted", "failed", SESSION_ID)
  const unadopted: string[] = []
  await withStateHome("claude-host-no-adoption-", () =>
    loadedOver(root, recordingHost(unadopted), false, () => false),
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
      locatingRecordingHost(calls, SESSION_ID, root),
      true,
      () => calls.length > 0 && readAutoResumeMarker(root, slug) === undefined,
    ),
  )
  expect(calls.length).toBeGreaterThan(0)
  expect(readAutoResumeMarker(root, slug)).toBeUndefined()
})

test("a failed run whose repair spent its reload budget is held back by its stop marker, and a later load does not adopt it", async () => {
  const root = await scratch()
  const slug = "0001-spent-repair"
  await savedRun(root, slug, "failed", SESSION_ID)
  await writeAutoResumeMarker(root, slug, {
    at: Date.now(),
    attempts: MAX_AUTO_RESUME_ATTEMPTS,
    reason: SELF_REPAIR_REASON,
  })
  const prompts: string[] = []
  const refused: string[] = []
  await withStateHome("claude-host-spent-repair-", () =>
    loadedOver(root, liveHost(root, prompts, refused), true, () => prompts.length > 0),
  )
  expect(prompts).toHaveLength(1)
  expect(prompts[0]).toContain(`skipped after ${MAX_AUTO_RESUME_ATTEMPTS} host reload attempts`)
  expect(await stopRequestReason(root, slug)).toContain("the automatic repair's own limit")
  expect(readAutoResumeMarker(root, slug)).toBeUndefined()
  const adopted: string[] = []
  await withStateHome("claude-host-spent-repair-reload-", () =>
    loadedOver(root, recordingHost(adopted), true, () => false),
  )
  // An adoption looks up the run's invoking session; the load's scan notice is all this one sends.
  expect(adopted).not.toContain("get")
  expect(readAutoResumeMarker(root, slug)).toBeUndefined()
})

test("a saved run whose invoking session is unreadable reports its skipped resume to this conversation", async () => {
  const root = await scratch()
  const slug = "0001-stale-invoker"
  const staleSession = "ses_from_an_earlier_session"
  await savedRun(root, slug, "stopped", staleSession)
  const saved = await within(loadCheckpoint(root, slug), LABEL)
  if (saved === undefined) {
    throw new Error("the saved run was not written")
  }
  await saveCheckpoint(root, { ...saved, stopReason: interruptedCause(UNLOAD_REASON) })
  await writeAutoResumeMarker(root, slug, {
    at: Date.now(),
    attempts: MAX_AUTO_RESUME_ATTEMPTS,
    reason: UNLOAD_REASON,
  })
  const prompts: string[] = []
  const refused: string[] = []
  const lifecycle = await within(
    startClaudeServer(engineConfig(root, SESSION_ID), eventQueue([]), {
      createHost: liveHost(root, prompts, refused),
      serve: serveUntilAborted(),
      roles: roleDriver(true),
    }),
    WAIT_LABEL,
  )
  await pollUntil(() => prompts.length > 0, POLL)
  await within(lifecycle.unload(), LABEL)
  expect(refused).toEqual([])
  expect(prompts).toHaveLength(1)
  expect(prompts[0]).toContain(`Makina did not auto-resume ${planDirPath(root, slug)}`)
  expect(prompts[0]).toContain("skipped after 3 host reload attempts")
})

test("an unreadable resume marker is logged on load and leaves the saved run and its marker untouched", async () => {
  const root = await scratch()
  await initTestRepository(root)
  await writeFile(join(root, "README.md"), "fixture\n")
  await gitOk(root, ["add", "--", "README.md"])
  await gitOk(root, ["commit", "-qm", "test: seed repository"])
  const slug = "0001-unreadable-marker"
  const checkpoint: Checkpoint = {
    slug,
    planDir: planDirPath(root, slug),
    baseBranch: "main",
    base: (await gitOk(root, ["rev-parse", "HEAD"])).trim(),
    phase: "stopped",
    planBranch: planBranchName(slug),
    integrationWorktree: integrationWorktreePath(root, slug),
    startedAt: Date.now(),
    updatedAt: Date.now(),
    tasks: {},
  }
  checkpoint.invokingSessionID = SESSION_ID
  await saveCheckpoint(root, checkpoint)
  // A directory at the marker path makes its read fail with EISDIR, which is not absence.
  const markerPath = join(slugDir(root, slug), "auto-resume.json")
  await mkdir(markerPath, { recursive: true })
  const logs: string[] = []
  const parts = createClaudeHost(engineConfig(root, SESSION_ID))
  const unload = await withStateHome("claude-host-unreadable-", () =>
    startMakina(parts.host, { log: (line) => logs.push(line) }),
  )
  try {
    await pollUntil(
      () => logs.some((line) => line.startsWith(`makina auto-resume for ${slug} failed`)),
      POLL,
    )
  } finally {
    await unload()
  }
  expect(logs.find((line) => line.includes(slug))).toContain("EISDIR")
  expect((await stat(markerPath)).isDirectory()).toBe(true)
  expect((await loadCheckpoint(root, slug))?.phase).toBe("stopped")
})
