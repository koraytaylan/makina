import { describe, expect, spyOn, test } from "bun:test"
import { chmod, readFile, rm, stat, utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { CHECKPOINT_FILE, planBranchName, registeredTask } from "../src/checkpoint.ts"
import { loadFactoryProgress, renderProgress } from "../src/factoryProgress.ts"
import { NO_ACCESS_MODE, READ_WRITE_MODE, RUNS_AS_ROOT } from "./execution.ts"
import {
  CLOCK_TICK_MS,
  FIXTURE_BASE_OID,
  OLD_LOCK_TIME,
  runModule,
  scratch,
  tasksModule,
  writeCheckpoint,
  writeProgressFixture,
} from "./factoryProgressFixtures.ts"

export function registerIdentityMemoTests(): void {
  test("a changing run leaves historical checkpoints and unchanged task packets cached", async () => {
    const root = await scratch()
    const current = "0002-current"
    await Promise.all(
      ["0001-history", current].map(async (slug, startedAt) => {
        const dir = await writeProgressFixture(root, slug)
        await writeCheckpoint(root, slug, { phase: "landed", startedAt })
        await utimes(join(dir, CHECKPOINT_FILE), OLD_LOCK_TIME, OLD_LOCK_TIME)
      }),
    )
    const reads = spyOn(await import("../src/checkpoint.ts"), "loadCheckpoint")
    const packets = spyOn(tasksModule, "readPlanTasks")
    try {
      expect((await loadFactoryProgress(root, "session-1"))?.slug).toBe(current)
      reads.mockClear()
      await writeCheckpoint(root, current, { phase: "stopped", startedAt: 1 })
      expect(await loadFactoryProgress(root, "session-1")).toMatchObject({
        slug: current,
        phase: "stopped",
      })
      expect(reads.mock.calls.map(([, slug]) => slug)).toEqual([current])
      expect(packets).toHaveBeenCalledTimes(1)
    } finally {
      reads.mockRestore()
      packets.mockRestore()
    }
  })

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

export function registerUnreadablePacketTests(): void {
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
        await chmod(packet, READ_WRITE_MODE).catch(() => undefined)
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
        await chmod(packet, READ_WRITE_MODE).catch(() => undefined)
      }
    })
  })
}

export function registerTolerantTaskTest(): void {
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

export function registerCountingTests(): void {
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

export function registerSessionProgressTest(): void {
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

    expect(await loadFactoryProgress(root, "other-session")).toMatchObject({
      slug,
      phase: "running",
    })
    await rm(join(stateDir, "run.lock"))
    expect(await loadFactoryProgress(root, "other-session")).toBeUndefined()
    await writeFile(join(stateDir, "run.lock"), "active\n")
    expect(await loadFactoryProgress(root, invokingSessionId)).toEqual({
      slug,
      phase: "running",
      completed: 1,
      total: 2,
      elapsedMs: expect.any(Number),
    })
  })
}
