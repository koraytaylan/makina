import { expect, test } from "bun:test"
import { mkdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import {
  CHECKPOINT_FILE,
  factoryDir,
  factoryStateSlugs,
  integrationCheckout,
  integrationWorktreePath,
  loadCheckpoint,
  PLAN_BRANCH_PREFIX,
  planBranchName,
  saveCheckpoint,
  slugDir,
  stopRequestPath,
  TASK_BRANCH_PREFIX,
  taskBranchName,
  taskCheckout,
  taskState,
  taskWorktreePath,
} from "../src/checkpoint.ts"
import { acquireLock, runLockIsLive } from "../src/checkpointLock.ts"
import { requestStop } from "../src/checkpointStop.ts"
import { type Checkpoint, DEVELOPER_FAILURE_STAGES } from "../src/checkpointTypes.ts"
import { PERMISSION_MODULUS } from "../src/config.ts"
import { INVOKING_SESSION_ID_KEY } from "../src/externalKeys.ts"
import { PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE } from "../src/fsPath.ts"
import {
  baseCheckpoint,
  COMMIT_OID_LENGTH,
  NONEXISTENT_PID,
  OLD_LOCK_TIME,
  SHA256_OID_LENGTH,
} from "./checkpointFixtures.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-checkpoint-")
let root = ""
const CHECKPOINT_WRITES = 20

test("owned checkout names derive from the slug state directory and host branch namespaces", () => {
  const repo = join("/repo", "checkout")
  const runDir = slugDir(repo, "0001-a")
  expect(runDir).toBe(join(repo, ".makina", "factory", "0001-a"))
  expect(planBranchName("0001-a")).toBe(`${PLAN_BRANCH_PREFIX}0001-a`)
  expect(planBranchName("0001-a")).toBe("plan/0001-a")
  expect(taskBranchName("0001-a", "0101")).toBe(`${TASK_BRANCH_PREFIX}0001-a/0101`)
  expect(taskBranchName("0001-a", "0101")).toBe("makina/0001-a/0101")
  expect(integrationWorktreePath(repo, "0001-a")).toBe(join(runDir, "wt", "plan"))
  expect(taskWorktreePath(repo, "0001-a", "0101")).toBe(join(runDir, "wt", "0101"))
  expect(integrationCheckout(repo, "0001-a")).toEqual({
    path: join(runDir, "wt", "plan"),
    branch: "plan/0001-a",
  })
  expect(taskCheckout(repo, "0001-a", "0101")).toEqual({
    path: join(runDir, "wt", "0101"),
    branch: "makina/0001-a/0101",
  })
})

test("strict state slugs list only directories and fail closed on unreadable state", async () => {
  root = await scratch()
  expect(await factoryStateSlugs(root)).toEqual([])
  await mkdir(slugDir(root, "0001-a"), { recursive: true })
  await writeFile(join(factoryDir(root), "stray.txt"), "not a run")
  expect(await factoryStateSlugs(root)).toEqual(["0001-a"])
  expect(await factoryStateSlugs(root).catch(() => [])).toEqual(["0001-a"])
  await rm(factoryDir(root), { recursive: true })
  await mkdir(join(root, ".makina"), { recursive: true })
  // A state path that is not a directory cannot be listed: strict callers refuse, best-effort ones see none.
  await writeFile(factoryDir(root), "not a directory")
  await expect(factoryStateSlugs(root)).rejects.toThrow()
  expect(await factoryStateSlugs(root).catch(() => [])).toEqual([])
})

test("concurrent lock attempts yield exactly one owner", async () => {
  root = await scratch()
  const attempts = await Promise.allSettled([
    acquireLock(root, "0001-a"),
    acquireLock(root, "0001-a"),
  ])
  expect(attempts.filter((result) => result.status === "fulfilled")).toHaveLength(1)
  const acquired = attempts.find((result) => result.status === "fulfilled")
  if (acquired?.status === "fulfilled") {
    await acquired.value()
    await acquired.value()
  }
  const release = await acquireLock(root, "0001-a")
  await release()
})

test("old locks owned by live processes do not expire, dead owners can be reclaimed", async () => {
  root = await scratch()
  const dir = slugDir(root, "0001-a")
  await mkdir(dir, { recursive: true })
  const path = join(dir, "run.lock")
  await writeFile(path, JSON.stringify({ pid: process.pid }))
  await utimes(path, OLD_LOCK_TIME, OLD_LOCK_TIME)
  await expect(acquireLock(root, "0001-a")).rejects.toThrow("appears active")
  await writeFile(path, JSON.stringify({ pid: NONEXISTENT_PID }))
  await utimes(path, OLD_LOCK_TIME, OLD_LOCK_TIME)
  const release = await acquireLock(root, "0001-a")
  await release()
})

test("a young lock whose owner pid is dead is released immediately", async () => {
  root = await scratch()
  const dir = slugDir(root, "0001-a")
  await mkdir(dir, { recursive: true })
  const path = join(dir, "run.lock")
  await writeFile(path, JSON.stringify({ pid: NONEXISTENT_PID }))
  expect(await runLockIsLive(root, "0001-a")).toBe(false)
  await expect(requestStop(root, "0001-a", "dashboard")).rejects.toThrow(
    "no active Makina run for 0001-a",
  )
  expect(await Bun.file(stopRequestPath(root, "0001-a")).exists()).toBe(false)
  const release = await acquireLock(root, "0001-a")
  await release()
})

test.each([
  ["placeholder", "active\n"],
  ["ownerless", JSON.stringify({ pid: "none" })],
])("a young %s lock without a parsable owner is still live", async (_label, owner) => {
  root = await scratch()
  const dir = slugDir(root, "0001-a")
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, "run.lock"), owner)
  expect(await runLockIsLive(root, "0001-a")).toBe(true)
  await expect(acquireLock(root, "0001-a")).rejects.toThrow("appears active")
})

test("a private lock's release cannot delete a replacement lock", async () => {
  root = await scratch()
  const release = await acquireLock(root, "0001-a")
  const path = join(slugDir(root, "0001-a"), "run.lock")
  expect((await stat(slugDir(root, "0001-a"))).mode % PERMISSION_MODULUS).toBe(
    PRIVATE_DIRECTORY_MODE,
  )
  expect((await stat(path)).mode % PERMISSION_MODULUS).toBe(PRIVATE_FILE_MODE)
  await writeFile(path, "replacement owner")
  await release()
  expect(await readFile(path, "utf8")).toBe("replacement owner")
})

test("concurrent checkpoint snapshots are atomic and ordered", async () => {
  root = await scratch()
  const checkpoint = baseCheckpoint(root, { phase: "running" })
  const writes = Array.from({ length: CHECKPOINT_WRITES }, (_, index) => {
    checkpoint.startedAt = index
    return saveCheckpoint(root, checkpoint)
  })
  await Promise.all(writes)
  expect((await loadCheckpoint(root, "0001-a"))?.startedAt).toBe(CHECKPOINT_WRITES - 1)
  await writeFile(join(slugDir(root, "0001-a"), CHECKPOINT_FILE), "broken json")
  await expect(loadCheckpoint(root, "0001-a")).rejects.toThrow("invalid factory checkpoint")
})

test("failure history and architect ownership persist, while older task checkpoints remain readable", async () => {
  root = await scratch()
  const checkpoint = baseCheckpoint(root, { phase: "running" })
  const task = taskState(checkpoint, "a")
  await saveCheckpoint(root, checkpoint)
  expect((await loadCheckpoint(root, checkpoint.slug))?.tasks.a).toEqual(task)
  task.stage = "architect"
  task.architectTakenOver = true
  task.developerFailureCount = 1
  task.gateFailureFingerprint = "stable-failure"
  task.failureReason = "Repeated identical gate failure"
  // Every recordable failure stage survives the validated load.
  task.developerFailures = DEVELOPER_FAILURE_STAGES.map((stage) => ({
    stage,
    instructions: "Prove the input",
    report: "Tried the existing API; missing input fails",
    evidence: `${stage} proof -> exit 1`,
  }))
  task.implementation = {
    role: "architect",
    instructions: "Repair it yourself",
    report: "Investigating missing input",
  }
  await saveCheckpoint(root, checkpoint)
  expect((await loadCheckpoint(root, checkpoint.slug))?.tasks.a).toEqual(task)
})

test("integration review progress survives a snapshot round trip", async () => {
  root = await scratch()
  const checkpoint = baseCheckpoint(root, {
    integration: {
      rounds: 2,
      stalled: 1,
      lastFindings: 4,
      lastDetail: "round 2 rejected 4 findings",
      sessionRecoveries: 1,
      reviewRecoveries: 1,
      reviewedHead: "a".repeat(COMMIT_OID_LENGTH),
      openFindings: [
        { title: "open finding", severity: "major", file: "src/a.ts" },
        { title: "stale record", severity: "major", planRecord: true },
      ],
      pendingFix: true,
    },
  })
  await saveCheckpoint(root, checkpoint)
  expect((await loadCheckpoint(root, "0001-a"))?.integration).toEqual({
    rounds: 2,
    stalled: 1,
    lastFindings: 4,
    lastDetail: "round 2 rejected 4 findings",
    sessionRecoveries: 1,
    reviewRecoveries: 1,
    reviewedHead: "a".repeat(COMMIT_OID_LENGTH),
    openFindings: [
      { title: "open finding", severity: "major", file: "src/a.ts" },
      { title: "stale record", severity: "major", planRecord: true },
    ],
    pendingFix: true,
  })
})

test.each<Record<string, unknown>>([
  { integration: { rounds: -1, stalled: 0 } },
  { integration: { rounds: 1.5, stalled: 0 } },
  { integration: { rounds: "1", stalled: 0 } },
  { integration: { rounds: 1 } },
  { integration: { rounds: 1, stalled: -1 } },
  { integration: { rounds: 1, stalled: 0, lastFindings: -1 } },
  { integration: { rounds: 1, stalled: 0, lastFindings: "4" } },
  { integration: { rounds: 1, stalled: 0, sessionRecoveries: -1 } },
  { integration: { rounds: 1, stalled: 0, sessionRecoveries: "2" } },
  { integration: { rounds: 1, stalled: 0, reviewRecoveries: -1 } },
  { integration: { rounds: 1, stalled: 0, amendmentAttempts: -1 } },
  { integration: { rounds: 1, stalled: 0, amendmentAttempts: "0" } },
  { integration: { rounds: 1, stalled: 0, amendmentAttempts: 0.5 } },
  { integration: { rounds: 1, stalled: 0, pendingFix: "yes" } },
  { integration: { rounds: 1, stalled: 0, pendingFix: 1 } },
  { planApproved: "abc" },
  { planApproved: "A".repeat(COMMIT_OID_LENGTH) },
  { planApproved: 1 },
  { [INVOKING_SESSION_ID_KEY]: "" },
  { [INVOKING_SESSION_ID_KEY]: 1 },
  { integration: { rounds: 1, stalled: 0, reviewedHead: "short" } },
  { integration: { rounds: 1, stalled: 0, reviewedHead: "a".repeat(COMMIT_OID_LENGTH + 1) } },
  { integration: { rounds: 1, stalled: 0, reviewedHead: "A".repeat(SHA256_OID_LENGTH) } },
  { integration: { rounds: 1, stalled: 0, reviewedHead: "a".repeat(SHA256_OID_LENGTH + 1) } },
  { integration: { rounds: 1, stalled: 0, openFindings: [{ title: "x", severity: "high" }] } },
  { phase: "toString" },
  { integration: { rounds: 1, stalled: 0, openFindings: [{ severity: "major" }] } },
  { integration: { rounds: 1, stalled: 0, openFindings: [{ title: "x", planRecord: false }] } },
  { integration: { rounds: 1, stalled: 0, openFindings: [{ title: "x", planRecord: "true" }] } },
  { integration: [] },
])("malformed integration progress is refused: %j", async (invalid) => {
  root = await scratch()
  const checkpoint = baseCheckpoint(root, invalid as unknown as Partial<Checkpoint>)
  await saveCheckpoint(root, checkpoint)
  await expect(loadCheckpoint(root, "0001-a")).rejects.toThrow("invalid factory checkpoint")
})
