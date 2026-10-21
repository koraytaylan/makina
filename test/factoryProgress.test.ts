import { describe, expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import process from "node:process"
import { taskCompletionCounts } from "../src/dashboard.ts"
import { loadFactoryProgress, renderProgress } from "../src/factoryProgress.ts"
import { writeFactoryActivity } from "../src/progress.ts"
import type { Checkpoint } from "../src/types.ts"

/** Hex digits of a full SHA-1 object ID; checkpoints accept only a full ID as `base`. */
const SHA1_OID_LENGTH = 40
/** A full object ID for on-disk checkpoint fixtures, which refuse abbreviated or symbolic bases. */
const FIXTURE_BASE_OID = "c".repeat(SHA1_OID_LENGTH)
const OLD_LOCK_TIME = new Date(0)
/** Exceeds every valid pid, so the liveness probe deterministically reports a dead owner. */
const DEAD_PID = 2_147_483_647
const NEWER_RUN_TIME = 100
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
      planBranch: `plan/${slug}`,
      integrationWorktree: join(root, "wt"),
      startedAt: 0,
      updatedAt: 0,
      phase: "running",
      invokingSessionID: "session-1",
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
  registerLockProgressTests()
  registerActivityProgressTest()
  registerNewestCheckpointTest()
  registerTolerantTaskTest()
  registerUnreadablePacketTests()
})

function registerUnreadablePacketTests(): void {
  // Root bypasses permission bits, so the EACCES fixture only runs as a regular user.
  describe.skipIf(RUNS_AS_ROOT)("permission-denied packets", () => {
    test("names an unreadable packet as the cause instead of hiding it", async () => {
      const root = await mkdtemp(join(tmpdir(), "makina-progress-unreadable-"))
      const packet = join(root, "docs", "plans", "0001-progress", "tasks", "0101-first.md")
      try {
        const slug = "0001-progress"
        await writeProgressFixture(root, slug)
        await writeCheckpoint(root, slug, { phase: "stopped" })
        await chmod(packet, NO_ACCESS_MODE)
        const progress = await loadFactoryProgress(root, "session-1")
        expect(progress).toMatchObject({ slug, phase: "stopped", completed: 0, total: 2 })
        expect(progress?.reason).toBeUndefined()
        expect(progress?.readError).toStartWith("plan files unreadable: tasks/0101-first.md: ")
        expect(progress?.readError).toContain("EACCES")
      } finally {
        await chmod(packet, FILE_MODE).catch(() => undefined)
        await rm(root, { recursive: true, force: true })
      }
    })

    test("names an unreadable packet of a live run without resurfacing a stale stop reason", async () => {
      const root = await mkdtemp(join(tmpdir(), "makina-progress-unreadable-live-"))
      const packet = join(root, "docs", "plans", "0001-progress", "tasks", "0101-first.md")
      try {
        const slug = "0001-progress"
        const dir = await writeProgressFixture(root, slug)
        await writeCheckpoint(root, slug, { stopReason: "stopped before the resume" })
        await writeFile(join(dir, "run.lock"), "active\n")
        await chmod(packet, NO_ACCESS_MODE)
        const progress = await loadFactoryProgress(root, "session-1")
        expect(progress).toMatchObject({ slug, phase: "running", completed: 0, total: 2 })
        expect(progress?.readError).toStartWith("plan files unreadable: tasks/0101-first.md: ")
        expect(progress?.readError).toContain("EACCES")
      } finally {
        await chmod(packet, FILE_MODE).catch(() => undefined)
        await rm(root, { recursive: true, force: true })
      }
    })
  })
}

function registerTolerantTaskTest(): void {
  test("keeps reporting progress when the plan no longer passes authoring validation", async () => {
    const root = await mkdtemp(join(tmpdir(), "makina-progress-tolerant-"))
    try {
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
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
}

function registerCountingTests(): void {
  test("counts runnable tasks completed in the checkpoint and plan", () => {
    const progress = taskCompletionCounts(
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
    const root = await mkdtemp(join(tmpdir(), "makina-progress-"))
    try {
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
          planBranch: `plan/${slug}`,
          integrationWorktree: join(root, "wt"),
          startedAt: 0,
          updatedAt: 0,
          phase: "running",
          ...Object.fromEntries([["invokingSessionID", invokingSessionId]]),
          tasks: {
            first: {
              stage: "done",
              transientRetries: 0,
              gateAttempts: 0,
              reviewAttempts: 0,
              mergeAttempts: 0,
              worktree: "",
              branch: "",
            },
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
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
}

function registerActivityProgressTest(): void {
  test("includes live host activity for a running integration", async () => {
    const root = await mkdtemp(join(tmpdir(), "makina-progress-activity-"))
    try {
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
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
}

function registerInactiveProgressTests(): void {
  test.each(["running", "integrating", "stopping"] as const)(
    "does not report stale %s checkpoint as active without a lock",
    async (phase) => {
      const root = await mkdtemp(join(tmpdir(), "makina-progress-stale-"))
      try {
        const slug = "0001-progress"
        await writeProgressFixture(root, slug)
        await writeCheckpoint(root, slug, { phase })
        expect(await loadFactoryProgress(root, "session-1")).toMatchObject({
          phase: "interrupted",
          total: 2,
        })
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  test.each(["stopped", "failed", "landed"] as const)(
    "shows %s terminal progress without a live lock",
    async (phase) => {
      const root = await mkdtemp(join(tmpdir(), "makina-progress-terminal-"))
      try {
        const slug = "0001-progress"
        await writeProgressFixture(root, slug)
        await writeCheckpoint(root, slug, { phase })
        expect(await loadFactoryProgress(root, "session-1")).toMatchObject({ phase })
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  test("exposes the terminal stop or failure reason", async () => {
    const root = await mkdtemp(join(tmpdir(), "makina-progress-reason-"))
    try {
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
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
}

function registerLockProgressTests(): void {
  test("shows cooperative stopping and integration phases only with a live lock", async () => {
    const root = await mkdtemp(join(tmpdir(), "makina-progress-stop-"))
    try {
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
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("reuses live lock ownership even when the lock is old", async () => {
    const root = await mkdtemp(join(tmpdir(), "makina-progress-lock-"))
    try {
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
      // An unverifiable owner is reported with its cause, like the host's refusal to acquire it.
      await writeFile(lock, JSON.stringify({ owner: "unknown" }))
      await utimes(lock, OLD_LOCK_TIME, OLD_LOCK_TIME)
      const unverified = await loadFactoryProgress(root, "session-1")
      expect(unverified?.phase).toBe("unverified")
      expect(unverified?.reason).toContain("cannot determine owner")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
}

function registerNewestCheckpointTest(): void {
  test("selects newest matching run deterministically and isolates malformed checkpoints", async () => {
    const root = await mkdtemp(join(tmpdir(), "makina-progress-newest-"))
    try {
      const slugs = ["0001-old", "0002-new", "0003-tie", "0004-other", "0005-invalid"]
      await Promise.all(
        slugs.map(async (slug) => {
          await writeProgressFixture(root, slug)
          await writeCheckpoint(root, slug, { phase: "stopped" })
        }),
      )
      await writeCheckpoint(root, "0001-old", { updatedAt: NEWER_RUN_TIME })
      await writeCheckpoint(root, "0002-new", { startedAt: NEWER_RUN_TIME, phase: "landed" })
      await writeCheckpoint(root, "0003-tie", { startedAt: NEWER_RUN_TIME, phase: "failed" })
      await writeCheckpoint(root, "0004-other", { invokingSessionID: "another-session" })
      await writeFile(join(root, ".makina", "factory", "0005-invalid", "state.json"), "{bad")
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
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
}
