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
import { DEVELOPER_FAILURE_STAGES } from "../src/checkpointTypes.ts"
import { PERMISSION_MODULUS, PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE } from "../src/fsPath.ts"
import { InvalidCheckpointError } from "../src/invalidCheckpointError.ts"
import { journalCheckpoint, MAX_CHECKPOINT_DELTAS, withJournal } from "../src/journal.ts"
import { forEachSequentially } from "../src/sequential.ts"
import { baseCheckpoint, NONEXISTENT_PID, OLD_LOCK_TIME } from "./checkpointFixtures.ts"
import { scratchDirectories } from "./execution.ts"
import { journalOfType, testJournal } from "./journalFixture.ts"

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

test("an invalid fatal fault flag refuses the saved run without modifying it", async () => {
  root = await scratch()
  const checkpoint = baseCheckpoint(root, { phase: "failed" })
  await saveCheckpoint(root, checkpoint)
  const file = join(slugDir(root, checkpoint.slug), CHECKPOINT_FILE)
  await writeFile(file, JSON.stringify({ ...checkpoint, fatalHostFault: "false" }))
  await expect(loadCheckpoint(root, checkpoint.slug)).rejects.toThrow("invalid factory checkpoint")
  expect(JSON.parse(await readFile(file, "utf8")).fatalHostFault).toBe("false")
})

test("a task's update and whether its followers were told persist, and neither is read in another shape", async () => {
  root = await scratch()
  const checkpoint = baseCheckpoint(root, { phase: "running" })
  const task = taskState(checkpoint, "a")
  task.update = "The command now has a flag."
  task.followersTold = true
  await saveCheckpoint(root, checkpoint)
  expect((await loadCheckpoint(root, checkpoint.slug))?.tasks.a).toEqual(task)
  const file = join(slugDir(root, checkpoint.slug), CHECKPOINT_FILE)
  const broken = (fields: object) =>
    JSON.stringify({ ...checkpoint, tasks: { a: { ...task, ...fields } } })
  await writeFile(file, broken({ update: 1 }))
  await expect(loadCheckpoint(root, checkpoint.slug)).rejects.toThrow("invalid factory checkpoint")
  await writeFile(file, broken({ followersTold: "yes" }))
  await expect(loadCheckpoint(root, checkpoint.slug)).rejects.toThrow("invalid factory checkpoint")
})

test("a saved defect class keeps its other reports and an invalid report refuses the checkpoint unchanged", async () => {
  root = await scratch()
  const checkpoint = baseCheckpoint(root)
  const task = taskState(checkpoint, "a")
  const report = { title: "same", file: "b.ts", fix: "replace B" }
  task.reviewLedger = [{ title: "same", file: "a.ts", additionalReports: [report] }]
  await saveCheckpoint(root, checkpoint)
  expect((await loadCheckpoint(root, checkpoint.slug))?.tasks.a.reviewLedger).toEqual(
    task.reviewLedger,
  )
  const file = join(slugDir(root, checkpoint.slug), CHECKPOINT_FILE)
  await forEachSequentially(
    [{ fix: 1 }, { restates: 1 }, { additionalReports: [report] }],
    async (fields) => {
      const invalid = { ...report, ...fields }
      const broken = JSON.stringify(checkpoint).replace(JSON.stringify(report), () =>
        JSON.stringify(invalid),
      )
      await writeFile(file, broken)
      await expect(loadCheckpoint(root, checkpoint.slug)).rejects.toThrow(
        "invalid factory checkpoint",
      )
      expect(await readFile(file, "utf8")).toBe(broken)
    },
  )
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
    report: "Tried the existing API; missing input fails",
    evidence: `${stage} proof -> exit 1`,
  }))
  task.implementation = {
    role: "architect",
    report: "Investigating missing input",
  }
  await saveCheckpoint(root, checkpoint)
  expect((await loadCheckpoint(root, checkpoint.slug))?.tasks.a).toEqual(task)
})

test("an invalid checkpoint rejects with its own error class, and an unreadable one does not", async () => {
  root = await scratch()
  const checkpoint = baseCheckpoint(root)
  await saveCheckpoint(root, checkpoint)
  const file = join(slugDir(root, checkpoint.slug), CHECKPOINT_FILE)
  await forEachSequentially(
    ["broken json", JSON.stringify({ ...checkpoint, phase: 1 })],
    async (text) => {
      await writeFile(file, text)
      await expect(loadCheckpoint(root, checkpoint.slug)).rejects.toBeInstanceOf(
        InvalidCheckpointError,
      )
    },
  )
  await rm(file)
  await mkdir(file)
  const unreadable = await loadCheckpoint(root, checkpoint.slug).catch((error: unknown) => error)
  expect(unreadable).toBeInstanceOf(Error)
  expect(unreadable).not.toBeInstanceOf(InvalidCheckpointError)
})

test("checkpoint journal records changed tasks between full phases while durable saves stay complete", async () => {
  root = await scratch()
  const journal = await testJournal()
  const checkpoint = baseCheckpoint(root, { phase: "running" })
  const save = () => withJournal(journal, () => saveCheckpoint(root, checkpoint))
  const first = taskState(checkpoint, "a")
  first.update = "one"
  taskState(checkpoint, "b")
  await save()
  first.update = "two"
  await save()
  expect((await loadCheckpoint(root, checkpoint.slug))?.tasks).toEqual(checkpoint.tasks)
  const changes = await journalOfType(journal.directory, "checkpoint.delta")
  expect(changes).toHaveLength(1)
  expect(changes[0]?.tasks).toEqual({ a: first })
  checkpoint.phase = "stopped"
  await save()
  const full = await journalOfType(journal.directory, "checkpoint")
  expect(full).toHaveLength(2)
  expect(full[0]?.checkpoint).toMatchObject({ tasks: { a: { update: "one" } } })
  expect(full[1]?.checkpoint).toEqual(checkpoint)
})

test("the journal renews its checkpoint after a bounded run of changes and after task removal", async () => {
  const journal = await testJournal()
  const checkpoint = baseCheckpoint(await scratch(), { phase: "running" })
  const task = taskState(checkpoint, "a")
  withJournal(journal, () => {
    journalCheckpoint(checkpoint)
    for (let i = 0; i <= MAX_CHECKPOINT_DELTAS; i += 1) {
      task.gateAttempts += 1
      journalCheckpoint(checkpoint)
    }
    checkpoint.tasks = {}
    journalCheckpoint(checkpoint)
  })
  expect(await journalOfType(journal.directory, "checkpoint.delta")).toHaveLength(
    MAX_CHECKPOINT_DELTAS,
  )
  expect(await journalOfType(journal.directory, "checkpoint")).toMatchObject([
    { checkpoint: { tasks: { a: { gateAttempts: 0 } } } },
    { checkpoint: { tasks: { a: task } } },
    { checkpoint },
  ])
})
