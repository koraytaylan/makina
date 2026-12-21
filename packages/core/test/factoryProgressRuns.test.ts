import { describe, expect, spyOn, test } from "bun:test"
import { readFile, rm, utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import {
  admissionLockPath,
  CHECKPOINT_FILE,
  runLockPath,
  selfRepairLockPath,
} from "../src/checkpoint.ts"
import { acquireAdmissionLock, acquireLock } from "../src/checkpointLock.ts"
import { requestStop } from "../src/checkpointStop.ts"
import { UNEXPECTED_FAILURE_CAUSE } from "../src/errorMessage.ts"
import { INVOKING_SESSION_ID_KEY } from "../src/externalKeys.ts"
import { loadFactoryProgress } from "../src/factoryProgress.ts"
import { OWNERLESS_LOCK, plantStaleOwnerlessLock } from "./checkpointFixtures.ts"
import { withoutAccess } from "./dashboardFixtures.ts"
import { RUNS_AS_ROOT } from "./execution.ts"
import {
  CLOCK_TICK_MS,
  OLD_LOCK_TIME,
  runModule,
  scratch,
  writeCheckpoint,
  writeProgressFixture,
} from "./factoryProgressFixtures.ts"
import {
  registerActivityProgressTest,
  registerInactiveProgressTests,
  registerLiveRunSelectionTests,
  registerLockProgressTests,
  registerMetricsProgressTests,
  registerNewestCheckpointTest,
} from "./factoryProgressRuns.ts"

describe("factory task progress", () => {
  registerInactiveProgressTests()
  registerMetricsProgressTests()
  registerLockProgressTests()
  registerActivityProgressTest()
  registerLiveRunSelectionTests()
  registerNewestCheckpointTest()
})

test("a first admission takes precedence over earlier landed progress before saving a checkpoint", async () => {
  const root = await scratch()
  const landed = "0001-landed"
  await writeProgressFixture(root, landed)
  await writeCheckpoint(root, landed, { phase: "landed" })
  const slug = "0002-starting"
  await writeProgressFixture(root, slug)
  expect(await loadFactoryProgress(root, "session-1")).toMatchObject({
    slug: landed,
    phase: "landed",
  })
  const releaseAdmission = await acquireAdmissionLock(root, slug)
  try {
    expect(await loadFactoryProgress(root, "session-1")).toEqual({ slug, phase: "starting" })
    const releaseRun = await acquireLock(root, slug)
    try {
      expect(await loadFactoryProgress(root, "session-1")).toEqual({ slug, phase: "starting" })
      await writeCheckpoint(root, slug)
      // The admission still proves, so a saved checkpoint does not yet mean tasks run.
      expect(await loadFactoryProgress(root, "session-1")).toMatchObject({
        slug,
        phase: "starting",
      })
      await releaseAdmission()
      expect(await loadFactoryProgress(root, "session-1")).toMatchObject({
        slug,
        phase: "running",
        total: 2,
        completed: 0,
      })
    } finally {
      await releaseRun()
    }
  } finally {
    await releaseAdmission()
  }
})

test("a checkpointless admission reports its stop and leaves earlier progress available once released", async () => {
  const root = await scratch()
  const landed = "0001-landed"
  await writeProgressFixture(root, landed)
  await writeCheckpoint(root, landed, { phase: "landed" })
  const slug = "0002-starting"
  await writeProgressFixture(root, slug)
  const release = await acquireAdmissionLock(root, slug)
  try {
    await requestStop(root, slug, "dashboard")
    expect(await loadFactoryProgress(root, "session-1")).toEqual({ slug, phase: "stopping" })
  } finally {
    await release()
  }
  expect(await loadFactoryProgress(root, "session-1")).toMatchObject({
    slug: landed,
    phase: "landed",
  })
})

test("a checkpointless unverified lock is visible and cannot vouch for an unreadable checkpoint", async () => {
  const root = await scratch()
  const landed = "0001-landed"
  await writeProgressFixture(root, landed)
  await writeCheckpoint(root, landed, { phase: "landed" })
  const slug = "0002-starting"
  await writeProgressFixture(root, slug)
  const lock = admissionLockPath(root, slug)
  await plantStaleOwnerlessLock(lock)
  expect(await loadFactoryProgress(root, "session-1")).toEqual({
    slug,
    phase: "unverified",
    reason: UNEXPECTED_FAILURE_CAUSE,
  })
  const damaged = "0003-damaged"
  const dir = await writeProgressFixture(root, damaged)
  const checkpoint = join(dir, CHECKPOINT_FILE)
  await writeFile(checkpoint, "{truncated")
  await expect(loadFactoryProgress(root, "session-1")).rejects.toThrow("invalid factory checkpoint")
  expect(await readFile(lock, "utf8")).toBe(OWNERLESS_LOCK)
  expect(await readFile(checkpoint, "utf8")).toBe("{truncated")
})

test("a confirmed first admission names unreadable checkpoints without hiding its live progress", async () => {
  const root = await scratch()
  const damaged = "0001-damaged"
  const dir = await writeProgressFixture(root, damaged)
  const checkpoint = join(dir, CHECKPOINT_FILE)
  await writeFile(checkpoint, "{truncated")
  const slug = "0002-starting"
  await writeProgressFixture(root, slug)
  const release = await acquireAdmissionLock(root, slug)
  try {
    expect(await loadFactoryProgress(root, "session-1")).toEqual({
      slug,
      phase: "starting",
      checkpointErrors: [`${damaged}: the checkpoint is invalid`],
    })
    expect(await readFile(checkpoint, "utf8")).toBe("{truncated")
  } finally {
    await release()
  }
})

test("the dashboard and other sessions reuse a stable lock-free listing until a new lock appears", async () => {
  const root = await scratch()
  const slug = "0001-history"
  const dir = await writeProgressFixture(root, slug)
  await writeCheckpoint(root, slug, { phase: "landed" })
  await utimes(join(dir, CHECKPOINT_FILE), OLD_LOCK_TIME, OLD_LOCK_TIME)
  await utimes(dir, OLD_LOCK_TIME, OLD_LOCK_TIME)
  const listings = spyOn(await import("node:fs/promises"), "readdir")
  try {
    expect(await loadFactoryProgress(root, "another-session")).toBeUndefined()
    expect(await loadFactoryProgress(root, "session-1")).toMatchObject({ slug, phase: "landed" })
    expect(await runModule.observeRunState(root, slug, undefined)).toEqual({
      state: "interrupted",
    })
    expect(listings.mock.calls.filter(([path]) => path === dir)).toHaveLength(1)
    await writeFile(runLockPath(root, slug), JSON.stringify({ pid: process.pid }))
    expect(await loadFactoryProgress(root, "another-session")).toMatchObject({
      slug,
      phase: "running",
    })
  } finally {
    listings.mockRestore()
  }
})

test.each([
  [admissionLockPath, "starting"],
  [selfRepairLockPath, "repairing"],
  [runLockPath, "running"],
] as const)("a new %p lock and its changes override cached history", async (lockPath, phase) => {
  const root = await scratch()
  const slug = "0001-history"
  const dir = await writeProgressFixture(root, slug)
  await writeCheckpoint(root, slug, { phase: "landed" })
  await utimes(dir, OLD_LOCK_TIME, OLD_LOCK_TIME)
  expect(await loadFactoryProgress(root, "other")).toBeUndefined()
  await Bun.sleep(CLOCK_TICK_MS)
  const lock = lockPath(root, slug)
  await writeFile(lock, JSON.stringify({ pid: process.pid }))
  await utimes(dir, OLD_LOCK_TIME, OLD_LOCK_TIME)
  expect(await loadFactoryProgress(root, "other")).toMatchObject({ slug, phase })
  await plantStaleOwnerlessLock(lock)
  expect(await loadFactoryProgress(root, "other")).toMatchObject({
    slug,
    phase: "unverified",
    reason: UNEXPECTED_FAILURE_CAUSE,
  })
  expect(await readFile(lock, "utf8")).toBe(OWNERLESS_LOCK)
  await rm(lock)
  expect(await loadFactoryProgress(root, "other")).toBeUndefined()
})

test("a corrupt in-place rewrite in a stable directory rejects progress until corrected", async () => {
  const root = await scratch()
  const slug = "0001-history"
  const dir = await writeProgressFixture(root, slug)
  const file = join(dir, CHECKPOINT_FILE)
  await writeCheckpoint(root, slug, { phase: "landed" })
  await utimes(file, OLD_LOCK_TIME, OLD_LOCK_TIME)
  await utimes(dir, OLD_LOCK_TIME, OLD_LOCK_TIME)
  expect(await loadFactoryProgress(root, "other")).toBeUndefined()
  await writeFile(file, "{truncated")
  await expect(loadFactoryProgress(root, "other")).rejects.toThrow("invalid factory checkpoint")
  expect(await readFile(file, "utf8")).toBe("{truncated")
  await writeCheckpoint(root, slug, { phase: "failed" })
  expect(await loadFactoryProgress(root, "session-1")).toMatchObject({ slug, phase: "failed" })
})

test("a damaged checkpoint leaves confirmed live progress visible and cannot fall back to an unverified run", async () => {
  const root = await scratch()
  const damaged = "0001-history"
  const dir = await writeProgressFixture(root, damaged)
  const file = join(dir, CHECKPOINT_FILE)
  await writeFile(file, "{truncated")

  const unverified = "0002-unverified"
  await writeProgressFixture(root, unverified)
  await writeCheckpoint(root, unverified)
  const unverifiedLock = runLockPath(root, unverified)
  await plantStaleOwnerlessLock(unverifiedLock)

  const live = "0003-live"
  await writeProgressFixture(root, live)
  await writeCheckpoint(root, live, { [INVOKING_SESSION_ID_KEY]: "another-session" })
  const liveLock = runLockPath(root, live)
  await writeFile(liveLock, JSON.stringify({ pid: process.pid }))
  expect(await loadFactoryProgress(root, "session-1")).toMatchObject({
    slug: live,
    phase: "running",
    completed: 0,
    total: 2,
    checkpointErrors: [`${damaged}: the checkpoint is invalid`],
  })

  await rm(liveLock)
  await expect(loadFactoryProgress(root, "session-1")).rejects.toThrow("invalid factory checkpoint")
  expect(await readFile(file, "utf8")).toBe("{truncated")
  expect(await readFile(unverifiedLock, "utf8")).toBe(OWNERLESS_LOCK)
})

test("a lock created during the directory check is probed in the same poll", async () => {
  const root = await scratch()
  const slug = "0001-history"
  const dir = await writeProgressFixture(root, slug)
  await writeCheckpoint(root, slug, { phase: "landed" })
  await utimes(dir, OLD_LOCK_TIME, OLD_LOCK_TIME)
  const lock = runLockPath(root, slug)
  const files = await import("../src/fsPath.ts")
  const signature = files.cacheableSignature
  let listed = false
  const probe = spyOn(files, "cacheableSignature").mockImplementation(async (path, kind) => {
    if (path === dir) {
      if (listed) {
        await plantStaleOwnerlessLock(lock)
      }
      listed = true
    }
    return await signature(path, kind)
  })
  try {
    expect(await loadFactoryProgress(root, "other")).toMatchObject({
      slug,
      phase: "unverified",
      reason: UNEXPECTED_FAILURE_CAUSE,
    })
    expect(await readFile(lock, "utf8")).toBe(OWNERLESS_LOCK)
  } finally {
    probe.mockRestore()
  }
})

describe.skipIf(RUNS_AS_ROOT)("permission-denied run state", () => {
  test("denied access invalidates a warmed run and keeps its checkpoint intact", async () => {
    const root = await scratch()
    const slug = "0001-history"
    const dir = await writeProgressFixture(root, slug)
    const path = join(dir, CHECKPOINT_FILE)
    await writeCheckpoint(root, slug, { phase: "landed" })
    const before = await readFile(path, "utf8")
    await utimes(path, OLD_LOCK_TIME, OLD_LOCK_TIME)
    await utimes(dir, OLD_LOCK_TIME, OLD_LOCK_TIME)
    expect(await loadFactoryProgress(root, "session-1")).toMatchObject({ slug, phase: "landed" })
    await Bun.sleep(CLOCK_TICK_MS)
    await withoutAccess([dir], async () => {
      await expect(loadFactoryProgress(root, "session-1")).rejects.toMatchObject({ code: "EACCES" })
      expect(await runModule.observeRunState(root, slug, undefined)).toEqual({
        state: "unverified",
        lockError: "permission was denied",
      })
    })
    expect(await readFile(path, "utf8")).toBe(before)
    expect(await loadFactoryProgress(root, "session-1")).toMatchObject({ slug, phase: "landed" })
  })
})
