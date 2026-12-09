import { expect, test } from "bun:test"
import { mkdir, rm, utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { registeredTask } from "../src/checkpoint.ts"
import { UNEXPECTED_FAILURE_CAUSE } from "../src/errorMessage.ts"
import { INVOKING_SESSION_ID_KEY } from "../src/externalKeys.ts"
import { loadFactoryProgress } from "../src/factoryProgress.ts"
import { factoryActivityPath, writeFactoryActivity } from "../src/progress.ts"
import {
  ACTIVITY_LAST_AGO_MS,
  ACTIVITY_START_AGO_MS,
  DEAD_PID,
  NEWER_RUN_TIME,
  OLD_LOCK_TIME,
  RUN_SAVED_MS,
  RUN_STARTED_MS,
  scratch,
  writeCheckpoint,
  writeProgressFixture,
} from "./factoryProgressFixtures.ts"

export function registerActivityProgressTest(): void {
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

  test("keeps a live run shown and names the cause when its activity snapshot cannot be read", async () => {
    const root = await scratch()
    const slug = "0001-progress"
    const dir = await writeProgressFixture(root, slug)
    await writeCheckpoint(root, slug, { phase: "integrating" })
    await writeFile(join(dir, "run.lock"), "active\n")
    await mkdir(factoryActivityPath(root, slug))
    const progress = await loadFactoryProgress(root, "session-1")
    expect(progress).toMatchObject({ slug, phase: "integrating", total: 2 })
    expect(progress?.activity).toBeUndefined()
    expect(progress?.readError).toContain("activity.json is not a regular file")
  })
}

export function registerInactiveProgressTests(): void {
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

export function registerMetricsProgressTests(): void {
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

export function registerLockProgressTests(): void {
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

export function registerLiveRunSelectionTests(): void {
  test("shows a live run of another session over this session's landed run", async () => {
    const root = await scratch()
    await writeProgressFixture(root, "0001-landed")
    await writeCheckpoint(root, "0001-landed", { phase: "landed", startedAt: NEWER_RUN_TIME })
    const dir = await writeProgressFixture(root, "0002-live")
    await writeCheckpoint(root, "0002-live", { [INVOKING_SESSION_ID_KEY]: "another-session" })
    await writeFile(join(dir, "run.lock"), "active\n")
    expect(await loadFactoryProgress(root, "session-1")).toMatchObject({
      slug: "0002-live",
      phase: "running",
    })
  })

  test("prefers this session's own live run over another live run", async () => {
    const root = await scratch()
    const ownDir = await writeProgressFixture(root, "0001-own")
    await writeCheckpoint(root, "0001-own", { startedAt: 0 })
    await writeFile(join(ownDir, "run.lock"), "active\n")
    const otherDir = await writeProgressFixture(root, "0002-other")
    await writeCheckpoint(root, "0002-other", {
      startedAt: NEWER_RUN_TIME,
      [INVOKING_SESSION_ID_KEY]: "another-session",
    })
    await writeFile(join(otherDir, "run.lock"), "active\n")
    expect((await loadFactoryProgress(root, "session-1"))?.slug).toBe("0001-own")
  })

  test("falls back to this session's newest run when no run is live", async () => {
    const root = await scratch()
    await writeProgressFixture(root, "0001-own")
    await writeCheckpoint(root, "0001-own", { phase: "landed" })
    await writeProgressFixture(root, "0002-other")
    await writeCheckpoint(root, "0002-other", {
      phase: "stopped",
      startedAt: NEWER_RUN_TIME,
      [INVOKING_SESSION_ID_KEY]: "another-session",
    })
    expect(await loadFactoryProgress(root, "session-1")).toMatchObject({
      slug: "0001-own",
      phase: "landed",
    })
  })
}

export function registerNewestCheckpointTest(): void {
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
