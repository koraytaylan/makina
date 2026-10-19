import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import process from "node:process"
import {
  acquireLock,
  loadCheckpoint,
  saveCheckpoint,
  slugDir,
  taskState,
} from "../src/checkpoint.ts"
import type { Checkpoint } from "../src/types.ts"

const OLD_LOCK_TIME = new Date(0)
const NONEXISTENT_PID = 2_147_483_647
const CHECKPOINT_WRITES = 20
const COMMIT_OID_LENGTH = 40
let root = ""

afterEach(async () => {
  if (root) {
    await rm(root, { recursive: true, force: true })
  }
})

async function fixture(): Promise<string> {
  root = await mkdtemp(join(tmpdir(), "makina-checkpoint-"))
  return root
}

test("concurrent lock attempts yield exactly one owner", async () => {
  await fixture()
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
  await fixture()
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

test("a release cannot delete a replacement lock", async () => {
  await fixture()
  const release = await acquireLock(root, "0001-a")
  const path = join(slugDir(root, "0001-a"), "run.lock")
  await writeFile(path, "replacement owner")
  await release()
  expect(await readFile(path, "utf8")).toBe("replacement owner")
})

test("concurrent checkpoint snapshots are atomic and ordered", async () => {
  await fixture()
  const checkpoint: Checkpoint = {
    slug: "0001-a",
    planDir: "docs/plans/0001-a",
    baseBranch: "main",
    base: "abc",
    phase: "running",
    planBranch: "plan/0001-a",
    integrationWorktree: join(root, "wt"),
    startedAt: 0,
    updatedAt: 0,
    tasks: {},
  }
  const writes = Array.from({ length: CHECKPOINT_WRITES }, (_, index) => {
    checkpoint.startedAt = index
    return saveCheckpoint(root, checkpoint)
  })
  await Promise.all(writes)
  expect((await loadCheckpoint(root, "0001-a"))?.startedAt).toBe(CHECKPOINT_WRITES - 1)
  await writeFile(join(slugDir(root, "0001-a"), "state.json"), "broken json")
  await expect(loadCheckpoint(root, "0001-a")).rejects.toThrow("invalid factory checkpoint")
})

test("failure history and architect ownership persist, while older task checkpoints remain readable", async () => {
  await fixture()
  const checkpoint: Checkpoint = {
    slug: "0001-a",
    planDir: "docs/plans/0001-a",
    baseBranch: "main",
    base: "abc",
    phase: "running",
    planBranch: "plan/0001-a",
    integrationWorktree: join(root, "wt"),
    startedAt: 0,
    updatedAt: 0,
    tasks: {},
  }
  const task = taskState(checkpoint, "a")
  await saveCheckpoint(root, checkpoint)
  expect((await loadCheckpoint(root, checkpoint.slug))?.tasks.a).toEqual(task)
  task.stage = "architect"
  task.architectTakenOver = true
  task.developerFailureCount = 1
  task.gateFailureFingerprint = "stable-failure"
  task.failureReason = "Repeated identical gate failure"
  task.developerFailures = [
    {
      stage: "gate",
      instructions: "Prove the input",
      report: "Tried the existing API; missing input fails",
      evidence: "gate proof -> exit 1",
    },
  ]
  task.implementation = {
    role: "architect",
    instructions: "Repair it yourself",
    report: "Investigating missing input",
  }
  await saveCheckpoint(root, checkpoint)
  expect((await loadCheckpoint(root, checkpoint.slug))?.tasks.a).toEqual(task)
})

test("integration review progress survives a snapshot round trip", async () => {
  await fixture()
  const checkpoint: Checkpoint = {
    slug: "0001-a",
    planDir: "docs/plans/0001-a",
    baseBranch: "main",
    base: "abc",
    phase: "stopped",
    planBranch: "plan/0001-a",
    integrationWorktree: join(root, "wt"),
    startedAt: 0,
    updatedAt: 0,
    integration: {
      rounds: 2,
      stalled: 1,
      lastFindings: 4,
      lastDetail: "round 2 rejected 4 findings",
      sessionRecoveries: 1,
      reviewRecoveries: 1,
      reviewedHead: "a".repeat(COMMIT_OID_LENGTH),
      openFindings: [{ title: "open finding", severity: "major", file: "src/a.ts" }],
    },
    tasks: {},
  }
  await saveCheckpoint(root, checkpoint)
  expect((await loadCheckpoint(root, "0001-a"))?.integration).toEqual({
    rounds: 2,
    stalled: 1,
    lastFindings: 4,
    lastDetail: "round 2 rejected 4 findings",
    sessionRecoveries: 1,
    reviewRecoveries: 1,
    reviewedHead: "a".repeat(COMMIT_OID_LENGTH),
    openFindings: [{ title: "open finding", severity: "major", file: "src/a.ts" }],
  })
})

test.each([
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
  { integration: { rounds: 1, stalled: 0, reviewedHead: "short" } },
  { integration: { rounds: 1, stalled: 0, openFindings: [{ severity: "major" }] } },
  { integration: [] },
])("malformed integration progress is refused: %j", async (invalid) => {
  await fixture()
  const checkpoint: Checkpoint = {
    slug: "0001-a",
    planDir: "docs/plans/0001-a",
    baseBranch: "main",
    base: "abc",
    phase: "stopped",
    planBranch: "plan/0001-a",
    integrationWorktree: join(root, "wt"),
    startedAt: 0,
    updatedAt: 0,
    tasks: {},
    ...(invalid as unknown as Partial<Checkpoint>),
  }
  await saveCheckpoint(root, checkpoint)
  await expect(loadCheckpoint(root, "0001-a")).rejects.toThrow("invalid factory checkpoint")
})

test.each([
  { developerFailureCount: -1 },
  { developerFailureCount: "1" },
  { architectTakenOver: "yes" },
  { developerFailures: {} },
  { developerFailures: [null] },
  { developerFailures: [{ stage: "land", instructions: "", report: "", evidence: "" }] },
  { implementation: { role: "reviewer", instructions: "", report: "" } },
  { implementation: [] },
  { gateFailureFingerprint: 1 },
  { failureReason: [] },
])("malformed failure-aware checkpoint state is refused: %j", async (invalid) => {
  await fixture()
  const checkpoint: Checkpoint = {
    slug: "0001-a",
    planDir: "docs/plans/0001-a",
    baseBranch: "main",
    base: "abc",
    phase: "running",
    planBranch: "plan/0001-a",
    integrationWorktree: join(root, "wt"),
    startedAt: 0,
    updatedAt: 0,
    tasks: {},
  }
  Object.assign(taskState(checkpoint, "a"), invalid)
  await saveCheckpoint(root, checkpoint)
  await expect(loadCheckpoint(root, checkpoint.slug)).rejects.toThrow("invalid factory checkpoint")
})
