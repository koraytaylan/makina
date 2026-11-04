import { describe, expect, spyOn, test } from "bun:test"
import { chmod, mkdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { planBranchName, registeredTask } from "../src/checkpoint.ts"
import { UNEXPECTED_FAILURE_CAUSE } from "../src/errorMessage.ts"
import { INVOKING_SESSION_ID_KEY } from "../src/externalKeys.ts"
import { loadFactoryProgress, renderProgress } from "../src/factoryProgress.ts"
import { writeFactoryActivity } from "../src/progress.ts"
import type { Checkpoint } from "../src/types.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-progress-")
// The module namespace is imported dynamically so its exports can be spied on.
const runModule = await import("../src/dashboardRun.ts")
const tasksModule = await import("../src/dashboardTasks.ts")

/** Hex digits of a full SHA-1 object ID; checkpoints accept only a full ID as `base`. */
const SHA1_OID_LENGTH = 40
/** A full object ID for on-disk checkpoint fixtures, which refuse abbreviated or symbolic bases. */
const FIXTURE_BASE_OID = "c".repeat(SHA1_OID_LENGTH)
const OLD_LOCK_TIME = new Date(0)
/** Exceeds every valid pid, so the liveness probe deterministically reports a dead owner. */
const DEAD_PID = 2_147_483_647
const NEWER_RUN_TIME = 100
const RUN_STARTED_MS = 1000
const RUN_SAVED_MS = 61_000
const ACTIVITY_START_AGO_MS = 60_000
const ACTIVITY_LAST_AGO_MS = 1000
/** No permission bits: reading fails with EACCES for any non-root owner. */
const NO_ACCESS_MODE = 0o000
/** Restores a file's owner read access before cleanup. */
const FILE_MODE = 0o644
/** Root bypasses permission bits, so EACCES fixtures cannot fail as root. */
const RUNS_AS_ROOT = process.getuid?.() === 0

async function writeCheckpoint(
  root: string,
  slug: string,
  overrides: Partial<Checkpoint> = {},
): Promise<void> {
  await writeFile(
    join(root, ".makina", "factory", slug, "state.json"),
    JSON.stringify({
      slug,
      planDir: `docs/plans/${slug}`,
      baseBranch: "main",
      base: FIXTURE_BASE_OID,
      planBranch: planBranchName(slug),
      integrationWorktree: join(root, "wt"),
      startedAt: 0,
      updatedAt: 0,
      phase: "running",
      [INVOKING_SESSION_ID_KEY]: "session-1",
      tasks: {},
      ...overrides,
    }),
  )
}

async function writeProgressFixture(root: string, slug: string): Promise<string> {
  const planDir = join(root, "docs", "plans", slug)
  const tasksDir = join(planDir, "tasks")
  const stateDir = join(root, ".makina", "factory", slug)
  await mkdir(tasksDir, { recursive: true })
  await mkdir(stateDir, { recursive: true })
  await writeFile(join(planDir, "PLAN.md"), "# Progress plan\n")
  await writeFile(
    join(planDir, "ARCHITECTURE.md"),
    "# Architecture\n\n## Invariants\n\nNone.\n\n## State\n\nNone.\n\n## Untrusted inputs\n\nNone.\n",
  )
  await writeFile(join(planDir, "STATUS.md"), "# Progress\n")
  const tasks: [string, boolean][] = [
    ["first", false],
    ["second", false],
    ["gated", true],
  ]
  await Promise.all(
    tasks.map(([id, gated]) =>
      writeFile(
        join(tasksDir, `0101-${id}.md`),
        `---\nid: ${id}\ntitle: ${id}\nworkstream: "0101"\nkind: task\ndepends_on: []\ngated: ${gated}\ntouches: [src/${id}.ts]\nstatus: todo\nmerged_as: ""\n---\n**Steps:**\n1. Build ${id}.\n\n- **Done when:** verify ${id} output.\n`,
      ),
    ),
  )
  return stateDir
}

describe("factory task progress", () => {
  registerCountingTests()
  registerSessionProgressTest()
  registerInactiveProgressTests()
  registerMetricsProgressTests()
  registerLockProgressTests()
  registerActivityProgressTest()
  registerNewestCheckpointTest()
  registerTolerantTaskTest()
  registerUnreadablePacketTests()
  registerIdentityMemoTests()
})

/** Lets the coarse kernel clock advance, so a rewrite in the same tick still gets a later change time. */
const CLOCK_TICK_MS = 20

function registerIdentityMemoTests(): void {
  test("a poll re-reads packets only when their identity changes, and re-reads a same-size rewrite", async () => {
    const root = await scratch()
    await writeProgressFixture(root, "0001-memo")
    await writeCheckpoint(root, "0001-memo", { phase: "stopped" })
    const reads = spyOn(tasksModule, "readPlanTasks")
    try {
      const first = await loadFactoryProgress(root, "session-1")
      expect(await loadFactoryProgress(root, "session-1")).toEqual(first)
      expect(reads).toHaveBeenCalledTimes(1)
      const packet = join(root, "docs", "plans", "0001-memo", "tasks", "0101-first.md")
      const { mtime } = await stat(packet)
      const text = await readFile(packet, "utf8")
      await Bun.sleep(CLOCK_TICK_MS)
      await writeFile(packet, text.replace("Build first.", "Build FIRST."))
      await utimes(packet, mtime, mtime)
      await loadFactoryProgress(root, "session-1")
      expect(reads).toHaveBeenCalledTimes(2)
    } finally {
      reads.mockRestore()
    }
  })
}

function registerUnreadablePacketTests(): void {
  // Root bypasses permission bits, so the EACCES fixture only runs as a regular user.
  describe.skipIf(RUNS_AS_ROOT)("permission-denied packets", () => {
    test("names an unreadable packet as the cause instead of hiding it", async () => {
      const root = await scratch()
      const packet = join(root, "docs", "plans", "0001-progress", "tasks", "0101-first.md")
      try {
        const slug = "0001-progress"
        await writeProgressFixture(root, slug)
        await writeCheckpoint(root, slug, { phase: "stopped" })
        await chmod(packet, NO_ACCESS_MODE)
        const progress = await loadFactoryProgress(root, "session-1")
        expect(progress).toMatchObject({ slug, phase: "stopped", completed: 0, total: 2 })
        expect(progress?.reason).toBeUndefined()
        expect(progress?.readError).toBe("could not read the plan files (permission denied)")
      } finally {
        await chmod(packet, FILE_MODE).catch(() => undefined)
      }
    })

    test("names an unreadable packet of a live run without resurfacing a stale stop reason", async () => {
      const root = await scratch()
      const packet = join(root, "docs", "plans", "0001-progress", "tasks", "0101-first.md")
      try {
        const slug = "0001-progress"
        const dir = await writeProgressFixture(root, slug)
        await writeCheckpoint(root, slug, { stopReason: "stopped before the resume" })
        await writeFile(join(dir, "run.lock"), "active\n")
        await chmod(packet, NO_ACCESS_MODE)
        const progress = await loadFactoryProgress(root, "session-1")
        expect(progress).toMatchObject({ slug, phase: "running", completed: 0, total: 2 })
        expect(progress?.readError).toBe("could not read the plan files (permission denied)")
      } finally {
        await chmod(packet, FILE_MODE).catch(() => undefined)
      }
    })
  })
}

function registerTolerantTaskTest(): void {
  test("keeps reporting progress when the plan no longer passes authoring validation", async () => {
    const root = await scratch()
    const slug = "0001-progress"
    const dir = await writeProgressFixture(root, slug)
    await writeFile(join(root, "docs", "plans", slug, "ARCHITECTURE.md"), "broken\n")
    await writeFile(
      join(root, "docs", "plans", slug, "tasks", "0201-malformed.md"),
      "---\nid: [broken\n---\n",
    )
    await writeCheckpoint(root, slug)
    await writeFile(join(dir, "run.lock"), "active\n")
    expect(await loadFactoryProgress(root, "session-1")).toEqual({
      slug,
      phase: "running",
      completed: 0,
      total: 3,
      elapsedMs: expect.any(Number),
    })
  })
}

function registerCountingTests(): void {
  test("counts runnable tasks completed in the checkpoint and plan", () => {
    const progress = runModule.taskCompletionCounts(
      [
        { id: "first", gated: false, status: "todo" },
        { id: "second", gated: false, status: "done" },
        { id: "third", gated: false, status: "todo" },
        { id: "gate", gated: true, status: "todo" },
      ],
      { first: { stage: "done" } },
    )

    expect(progress).toEqual({ completed: 2, total: 3 })
  })

  test("renders a bounded bar with counts", () => {
    expect(renderProgress({ completed: 3, total: 8 })).toBe("███░░░░░░░ 3/8")
    expect(renderProgress({ completed: 20, total: 8 })).toBe("██████████ 8/8")
  })
}

function registerSessionProgressTest(): void {
  test("loads active run progress for its invoking session", async () => {
    const root = await scratch()
    const slug = "0001-progress"
    const stateDir = await writeProgressFixture(root, slug)
    const invokingSessionId = "session-1"
    await writeFile(
      join(stateDir, "state.json"),
      JSON.stringify({
        slug,
        planDir: `docs/plans/${slug}`,
        baseBranch: "main",
        base: FIXTURE_BASE_OID,
        planBranch: planBranchName(slug),
        integrationWorktree: join(root, "wt"),
        startedAt: 0,
        updatedAt: 0,
        phase: "running",
        ...Object.fromEntries([["invokingSessionID", invokingSessionId]]),
        tasks: {
          first: { ...registeredTask(), stage: "done" },
        },
      }),
    )
    await writeFile(join(stateDir, "run.lock"), "active\n")

    expect(await loadFactoryProgress(root, "other-session")).toBeUndefined()
    expect(await loadFactoryProgress(root, invokingSessionId)).toEqual({
      slug,
      phase: "running",
      completed: 1,
      total: 2,
      elapsedMs: expect.any(Number),
    })
  })
}

function registerActivityProgressTest(): void {
  test("includes live host activity for a running integration", async () => {
    const root = await scratch()
    const slug = "0001-progress"
    const dir = await writeProgressFixture(root, slug)
    await writeCheckpoint(root, slug, { phase: "integrating" })
    await writeFile(join(dir, "run.lock"), "active\n")
    const now = Date.now()
    await writeFactoryActivity(root, slug, {
      stage: "review",
      label: "review batch",
      completed: 4,
      total: 70,
      startedAt: now - ACTIVITY_START_AGO_MS,
      updatedAt: now,
      lastProgressAt: now - ACTIVITY_LAST_AGO_MS,
    })
    expect(await loadFactoryProgress(root, "session-1")).toMatchObject({
      phase: "integrating",
      activity: { stage: "review", label: "review batch", completed: 4, total: 70 },
    })
  })
}

function registerInactiveProgressTests(): void {
  test.each(["running", "integrating", "stopping"] as const)(
    "does not report stale %s checkpoint as active without a lock",
    async (phase) => {
      const root = await scratch()
      const slug = "0001-progress"
      await writeProgressFixture(root, slug)
      await writeCheckpoint(root, slug, { phase })
      expect(await loadFactoryProgress(root, "session-1")).toMatchObject({
        phase: "interrupted",
        total: 2,
      })
    },
  )

  test.each(["stopped", "failed", "landed"] as const)(
    "shows %s terminal progress without a live lock",
    async (phase) => {
      const root = await scratch()
      const slug = "0001-progress"
      await writeProgressFixture(root, slug)
      await writeCheckpoint(root, slug, { phase })
      expect(await loadFactoryProgress(root, "session-1")).toMatchObject({ phase })
    },
  )

  test("exposes the terminal stop or failure reason", async () => {
    const root = await scratch()
    const slug = "0001-progress"
    await writeProgressFixture(root, slug)
    await writeCheckpoint(root, slug, {
      phase: "stopped",
      stopReason: "stop requested from the dashboard",
    })
    expect(await loadFactoryProgress(root, "session-1")).toMatchObject({
      phase: "stopped",
      reason: "stop requested from the dashboard",
    })
  })
}

function registerMetricsProgressTests(): void {
  test("reports a settled run's time to its last save and the tokens its tasks spent", async () => {
    const root = await scratch()
    const slug = "0001-progress"
    await writeProgressFixture(root, slug)
    const spent = { input: 3, output: 4, reasoning: 0, cacheRead: 0, cacheWrite: 0 }
    await writeCheckpoint(root, slug, {
      phase: "stopped",
      startedAt: RUN_STARTED_MS,
      updatedAt: RUN_SAVED_MS,
      integrationTokens: spent,
      tasks: { first: { ...registeredTask(), tokens: spent } },
    })
    expect(await loadFactoryProgress(root, "session-1")).toMatchObject({
      elapsedMs: RUN_SAVED_MS - RUN_STARTED_MS,
      tokens: { input: spent.input * 2, output: spent.output * 2 },
    })
  })

  test("omits tokens while no turn reported usage", async () => {
    const root = await scratch()
    const slug = "0001-progress"
    await writeProgressFixture(root, slug)
    await writeCheckpoint(root, slug, { phase: "stopped" })
    expect((await loadFactoryProgress(root, "session-1"))?.tokens).toBeUndefined()
  })
}

function registerLockProgressTests(): void {
  test("shows cooperative stopping and integration phases only with a live lock", async () => {
    const root = await scratch()
    const slug = "0001-progress"
    const dir = await writeProgressFixture(root, slug)
    await writeCheckpoint(root, slug, { phase: "integrating" })
    await writeFile(join(dir, "run.lock"), "active\n")
    expect((await loadFactoryProgress(root, "session-1"))?.phase).toBe("integrating")
    await writeFile(join(dir, "stop.requested"), "stop\n")
    expect((await loadFactoryProgress(root, "session-1"))?.phase).toBe("stopping")
    await rm(join(dir, "stop.requested"))
    await writeCheckpoint(root, slug, { phase: "stopping" })
    expect((await loadFactoryProgress(root, "session-1"))?.phase).toBe("stopping")
  })

  test("reuses live lock ownership even when the lock is old", async () => {
    const root = await scratch()
    const slug = "0001-progress"
    const dir = await writeProgressFixture(root, slug)
    await writeCheckpoint(root, slug)
    const lock = join(dir, "run.lock")
    await writeFile(lock, JSON.stringify({ pid: process.pid }))
    await utimes(lock, OLD_LOCK_TIME, OLD_LOCK_TIME)
    expect((await loadFactoryProgress(root, "session-1"))?.phase).toBe("running")
    await writeFile(lock, JSON.stringify({ pid: DEAD_PID }))
    await utimes(lock, OLD_LOCK_TIME, OLD_LOCK_TIME)
    expect((await loadFactoryProgress(root, "session-1"))?.phase).toBe("interrupted")
    // An unverifiable owner is reported in plain words, never the lock path or the parser text.
    await writeFile(lock, JSON.stringify({ owner: "unknown" }))
    await utimes(lock, OLD_LOCK_TIME, OLD_LOCK_TIME)
    const unverified = await loadFactoryProgress(root, "session-1")
    expect(unverified?.phase).toBe("unverified")
    expect(unverified?.reason).toBe(UNEXPECTED_FAILURE_CAUSE)
  })
}

function registerNewestCheckpointTest(): void {
  test("selects newest matching run deterministically", async () => {
    const root = await scratch()
    const slugs = ["0001-old", "0002-new", "0003-tie", "0004-other"]
    await Promise.all(
      slugs.map(async (slug) => {
        await writeProgressFixture(root, slug)
        await writeCheckpoint(root, slug, { phase: "stopped" })
      }),
    )
    await writeCheckpoint(root, "0001-old", { updatedAt: NEWER_RUN_TIME })
    await writeCheckpoint(root, "0002-new", { startedAt: NEWER_RUN_TIME, phase: "landed" })
    await writeCheckpoint(root, "0003-tie", { startedAt: NEWER_RUN_TIME, phase: "failed" })
    await writeCheckpoint(root, "0004-other", { [INVOKING_SESSION_ID_KEY]: "another-session" })
    expect(await loadFactoryProgress(root, "session-1")).toMatchObject({
      slug: "0003-tie",
      phase: "failed",
    })
    await writeCheckpoint(root, "0002-new", {
      startedAt: NEWER_RUN_TIME,
      updatedAt: NEWER_RUN_TIME,
      phase: "landed",
    })
    expect((await loadFactoryProgress(root, "session-1"))?.slug).toBe("0002-new")
  })

  test("an unreadable checkpoint rejects the progress read instead of showing an older run", async () => {
    const root = await scratch()
    await writeProgressFixture(root, "0001-older")
    await writeCheckpoint(root, "0001-older", { phase: "stopped" })
    await mkdir(join(root, ".makina", "factory", "0002-newer"), { recursive: true })
    await writeFile(join(root, ".makina", "factory", "0002-newer", "state.json"), "{truncated")
    await expect(loadFactoryProgress(root, "session-1")).rejects.toThrow(
      "invalid factory checkpoint",
    )
    await rm(join(root, ".makina", "factory", "0002-newer"), { recursive: true, force: true })
    expect((await loadFactoryProgress(root, "session-1"))?.slug).toBe("0001-older")
  })
}
