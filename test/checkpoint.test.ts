import { expect, test } from "bun:test"
import { mkdir, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises"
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
import { ensureGitignore } from "../src/checkpointIgnore.ts"
import {
  acquireLock,
  acquireSelfRepairLock,
  parseLockOwner,
  pidIsLive,
  runLockIsLive,
  selfRepairIsLive,
} from "../src/checkpointLock.ts"
import {
  isStopRequestReason,
  requestStop,
  STOP_SOURCES,
  type StopSource,
  stopRequested,
  stopRequestReason,
  stopRequestReasonSync,
} from "../src/checkpointStop.ts"
import { STOP_COMMAND_NAME, STOP_PLAN_COMMAND_TEXT } from "../src/commandText.ts"
import { PERMISSION_MODULUS } from "../src/config.ts"
import {
  INVOKING_SESSION_ID_KEY,
  ORCHESTRATOR_SESSION_ID_KEY,
  REVIEWER_SESSION_ID_KEY,
} from "../src/externalKeys.ts"
import { PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE } from "../src/fsPath.ts"
import { statusClean } from "../src/gitStatus.ts"
import { commitAll } from "../src/gitTree.ts"
import { forEachSequentially } from "../src/sequential.ts"
import { sha256Hex } from "../src/sha256.ts"
import {
  CHECKPOINT_PHASES,
  type Checkpoint,
  DEVELOPER_FAILURE_STAGES,
  TASK_STAGES,
} from "../src/types.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"

/** Reason a legacy timestamp-only or unparsable stop marker yields. */
const UNATTRIBUTED_STOP_REASON = "stop requested from an unidentified source"

const OLD_LOCK_TIME = new Date(0)
const NONEXISTENT_PID = 2_147_483_647
const CHECKPOINT_WRITES = 20
const STOP_MARKER_WRITES = 50
const COMMIT_OID_LENGTH = 40
const SHA256_OID_LENGTH = 64
const scratch = scratchDirectories("makina-checkpoint-")
let root = ""

async function fixture(): Promise<string> {
  root = await scratch()
  return root
}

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
  await fixture()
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

test("a young lock whose owner pid is dead is released immediately", async () => {
  await fixture()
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
  await fixture()
  const dir = slugDir(root, "0001-a")
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, "run.lock"), owner)
  expect(await runLockIsLive(root, "0001-a")).toBe(true)
  await expect(acquireLock(root, "0001-a")).rejects.toThrow("appears active")
})

test("a private lock's release cannot delete a replacement lock", async () => {
  await fixture()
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
  await fixture()
  const checkpoint = baseCheckpoint({ phase: "running" })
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
  await fixture()
  const checkpoint = baseCheckpoint({ phase: "running" })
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
  await fixture()
  const checkpoint = baseCheckpoint({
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
  await fixture()
  const checkpoint = baseCheckpoint(invalid as unknown as Partial<Checkpoint>)
  await saveCheckpoint(root, checkpoint)
  await expect(loadCheckpoint(root, "0001-a")).rejects.toThrow("invalid factory checkpoint")
})

test.each<Record<string, unknown>>([
  { developerFailureCount: -1 },
  { developerFailureCount: "1" },
  { architectCorrections: -1 },
  { architectCorrections: "1" },
  { toolchainAmendments: "1" },
  { toolchainAmendments: -1 },
  { architectTakenOver: "yes" },
  { developerFailures: {} },
  { developerFailures: [null] },
  { developerFailures: [{ stage: "land", instructions: "", report: "", evidence: "" }] },
  { implementation: { role: "reviewer", instructions: "", report: "" } },
  { implementation: [] },
  { gateFailureFingerprint: 1 },
  { failureReason: [] },
  { landingOid: "missing-landing" },
  { landingOid: "a".repeat(COMMIT_OID_LENGTH - 1) },
  { [REVIEWER_SESSION_ID_KEY]: 1 },
  { [REVIEWER_SESSION_ID_KEY]: "" },
  { [ORCHESTRATOR_SESSION_ID_KEY]: {} },
])("malformed failure-aware checkpoint state is refused: %j", async (invalid) => {
  await fixture()
  const checkpoint = baseCheckpoint({ phase: "running" })
  Object.assign(taskState(checkpoint, "a"), invalid)
  await saveCheckpoint(root, checkpoint)
  await expect(loadCheckpoint(root, checkpoint.slug)).rejects.toThrow("invalid factory checkpoint")
})

const TOKEN_TALLY = { input: 1, output: 2, reasoning: 3, cacheRead: 4, cacheWrite: 5 }

test.each([
  { startedAt: "yesterday" },
  { finishedAt: Number.NaN },
  { tokens: { ...TOKEN_TALLY, input: -1 } },
  { tokens: { ...TOKEN_TALLY, output: 1.5 } },
  { tokens: { input: 1 } },
  { tokens: [] },
])("malformed task timing or token state is refused: %j", async (invalid) => {
  await fixture()
  const checkpoint = baseCheckpoint({ phase: "running" })
  Object.assign(taskState(checkpoint, "a"), invalid)
  await saveCheckpoint(root, checkpoint)
  await expect(loadCheckpoint(root, checkpoint.slug)).rejects.toThrow("invalid factory checkpoint")
})

test.each([{ integrationTokens: { ...TOKEN_TALLY, cacheWrite: -1 } }, { integrationTokens: 7 }])(
  "malformed integration token state is refused: %j",
  async (invalid) => {
    await fixture()
    await saveCheckpoint(root, baseCheckpoint(invalid as unknown as Partial<Checkpoint>))
    await expect(loadCheckpoint(root, "0001-a")).rejects.toThrow("invalid factory checkpoint")
  },
)

test("task timing and token tallies survive a snapshot round trip", async () => {
  await fixture()
  const checkpoint = baseCheckpoint({ integrationTokens: TOKEN_TALLY })
  Object.assign(taskState(checkpoint, "a"), { startedAt: 5, finishedAt: 9, tokens: TOKEN_TALLY })
  await saveCheckpoint(root, checkpoint)
  const loaded = await loadCheckpoint(root, "0001-a")
  expect(loaded?.tasks.a).toMatchObject({ startedAt: 5, finishedAt: 9, tokens: TOKEN_TALLY })
  expect(loaded?.integrationTokens).toEqual(TOKEN_TALLY)
})

/** A valid stopped checkpoint for the fixture root, with `overrides` replacing its fields. */
function baseCheckpoint(overrides: Partial<Checkpoint> = {}): Checkpoint {
  return {
    slug: "0001-a",
    planDir: "docs/plans/0001-a",
    baseBranch: "main",
    base: "c".repeat(COMMIT_OID_LENGTH),
    phase: "stopped",
    planBranch: "plan/0001-a",
    integrationWorktree: join(root, "wt"),
    startedAt: 0,
    updatedAt: 0,
    tasks: {},
    ...overrides,
  }
}

test.each(["main", "abc1234", "-x"])(
  "a checkpoint base that is not a full object ID is refused: %s",
  async (base) => {
    await fixture()
    await saveCheckpoint(root, baseCheckpoint({ base }))
    await expect(loadCheckpoint(root, "0001-a")).rejects.toThrow("invalid factory checkpoint")
  },
)

test("a SHA-256 integration review head survives a snapshot round trip", async () => {
  await fixture()
  const checkpoint = baseCheckpoint()
  checkpoint.integration = { rounds: 1, stalled: 0, reviewedHead: "b".repeat(SHA256_OID_LENGTH) }
  await saveCheckpoint(root, checkpoint)
  expect((await loadCheckpoint(root, "0001-a"))?.integration?.reviewedHead).toBe(
    "b".repeat(SHA256_OID_LENGTH),
  )
})

test("valid amendment budget, landing OIDs and session IDs survive a snapshot round trip", async () => {
  await fixture()
  const checkpoint = baseCheckpoint()
  checkpoint.planApproved = "c".repeat(COMMIT_OID_LENGTH)
  checkpoint.invokingSessionID = "invoking"
  checkpoint.integration = { rounds: 1, stalled: 0, amendmentAttempts: 1 }
  Object.assign(taskState(checkpoint, "a"), {
    landingOid: "d".repeat(SHA256_OID_LENGTH),
    [REVIEWER_SESSION_ID_KEY]: "reviewer",
    [ORCHESTRATOR_SESSION_ID_KEY]: "orchestrator",
  })
  await saveCheckpoint(root, checkpoint)
  const loaded = await loadCheckpoint(root, "0001-a")
  expect(loaded?.planApproved).toBe(checkpoint.planApproved)
  expect(loaded?.invokingSessionID).toBe("invoking")
  expect(loaded?.integration?.amendmentAttempts).toBe(1)
  expect(loaded?.tasks.a).toMatchObject({
    landingOid: "d".repeat(SHA256_OID_LENGTH),
    [REVIEWER_SESSION_ID_KEY]: "reviewer",
    [ORCHESTRATOR_SESSION_ID_KEY]: "orchestrator",
  })
})

test("gate corrections and base gate verdicts survive a snapshot round trip", async () => {
  await fixture()
  const checkpoint = baseCheckpoint()
  checkpoint.baselineGates = { [sha256Hex("pass")]: true, [sha256Hex("fail")]: false }
  taskState(checkpoint, "a").gateCorrections = 2
  await saveCheckpoint(root, checkpoint)
  const loaded = await loadCheckpoint(root, "0001-a")
  expect(loaded?.baselineGates).toEqual(checkpoint.baselineGates)
  expect(loaded?.tasks.a?.gateCorrections).toBe(2)
})

test.each([
  [
    "a non-boolean base gate verdict",
    (checkpoint: Checkpoint) => {
      checkpoint.baselineGates = { key: "false" } as unknown as Record<string, boolean>
    },
  ],
  [
    "a negative gate correction count",
    (checkpoint: Checkpoint) => {
      taskState(checkpoint, "a").gateCorrections = -1
    },
  ],
])("%s is refused", async (_label, corrupt) => {
  await fixture()
  const checkpoint = baseCheckpoint()
  corrupt(checkpoint)
  await saveCheckpoint(root, checkpoint)
  await expect(loadCheckpoint(root, "0001-a")).rejects.toThrow("invalid factory checkpoint")
})

test("every declared phase and task stage loads back from a saved checkpoint", async () => {
  await fixture()
  const checkpoint = baseCheckpoint()
  for (const stage of TASK_STAGES) {
    taskState(checkpoint, stage).stage = stage
  }
  // Sequential: each snapshot must be loaded before the next one replaces it.
  await forEachSequentially(CHECKPOINT_PHASES, async (phase) => {
    checkpoint.phase = phase
    await saveCheckpoint(root, checkpoint)
    const loaded = await loadCheckpoint(root, "0001-a")
    expect(loaded?.phase).toBe(phase)
    expect(Object.values(loaded?.tasks ?? {}).map((task) => task.stage)).toEqual([...TASK_STAGES])
  })
})

test("an unknown task stage is refused", async () => {
  await fixture()
  const checkpoint = baseCheckpoint()
  Object.assign(taskState(checkpoint, "a"), { stage: "constructor" })
  await saveCheckpoint(root, checkpoint)
  await expect(loadCheckpoint(root, "0001-a")).rejects.toThrow("invalid factory checkpoint")
})

test("a durable snapshot leaves no temporary files behind and stays private", async () => {
  await fixture()
  await saveCheckpoint(root, baseCheckpoint())
  expect(await readdir(slugDir(root, "0001-a"))).toEqual(["state.json"])
  expect((await stat(slugDir(root, "0001-a"))).mode % PERMISSION_MODULUS).toBe(
    PRIVATE_DIRECTORY_MODE,
  )
  expect(
    (await stat(join(slugDir(root, "0001-a"), CHECKPOINT_FILE))).mode % PERMISSION_MODULUS,
  ).toBe(PRIVATE_FILE_MODE)
})

test("an unparsable snapshot reports the parser message without a class prefix and keeps the cause", async () => {
  await fixture()
  await mkdir(slugDir(root, "0001-a"), { recursive: true })
  await writeFile(join(slugDir(root, "0001-a"), "state.json"), "broken json")
  const error = (await loadCheckpoint(root, "0001-a").catch((caught: unknown) => caught)) as Error
  expect(error.message).toStartWith("refused: invalid factory checkpoint at ")
  expect(error.message).not.toContain("SyntaxError")
  expect(error.cause).toBeInstanceOf(SyntaxError)
})

test("a stop request needs a live run and refuses a crashed run's stale lock", async () => {
  await fixture()
  await expect(requestStop(root, "0001-a", "dashboard")).rejects.toThrow(
    "no active Makina run for 0001-a",
  )
  const dir = slugDir(root, "0001-a")
  await mkdir(dir, { recursive: true })
  const lock = join(dir, "run.lock")
  await writeFile(lock, JSON.stringify({ pid: NONEXISTENT_PID }))
  await utimes(lock, OLD_LOCK_TIME, OLD_LOCK_TIME)
  await expect(requestStop(root, "0001-a", "dashboard")).rejects.toThrow(
    `no active Makina run for 0001-a (stale lock at ${lock})`,
  )
  expect(await Bun.file(stopRequestPath(root, "0001-a")).exists()).toBe(false)
  await rm(lock)
  const release = await acquireLock(root, "0001-a")
  try {
    await requestStop(root, "0001-a", "dashboard")
    expect(await Bun.file(stopRequestPath(root, "0001-a")).exists()).toBe(true)
  } finally {
    await release()
  }
})

test("a failed run's automatic repair is stoppable, and its stop survives the repair's recovery lock", async () => {
  await fixture()
  const releaseRepair = await acquireSelfRepairLock(root, "0001-a")
  try {
    await expect(acquireSelfRepairLock(root, "0001-a")).rejects.toThrow(
      "an automatic repair appears active for plan '0001-a'",
    )
    await requestStop(root, "0001-a", "chat")
    // The repair's own recovery takes the run lock; the stop meant for the repair is kept.
    await (await acquireLock(root, "0001-a"))()
    expect(await stopRequested(root, "0001-a")).toBe(true)
  } finally {
    await releaseRepair()
  }
  expect(await selfRepairIsLive(root, "0001-a")).toBe(false)
  // Once the repair ended, a run lock clears the leftover marker as usual.
  await (await acquireLock(root, "0001-a"))()
  expect(await stopRequested(root, "0001-a")).toBe(false)
  await expect(requestStop(root, "0001-a", "chat")).rejects.toThrow(
    "no active Makina run for 0001-a",
  )
})

test("releasing an automatic-repair lock never removes another holder's lock", async () => {
  await fixture()
  const stale = await acquireSelfRepairLock(root, "0001-a")
  await stale()
  const current = await acquireSelfRepairLock(root, "0001-a")
  await stale()
  expect(await selfRepairIsLive(root, "0001-a")).toBe(true)
  await current()
  expect(await selfRepairIsLive(root, "0001-a")).toBe(false)
})

test.each([
  ["corrupt", "{not json"],
  ["ownerless", JSON.stringify({ pid: "none" })],
])(
  "a stop request against an indeterminate %s stale lock still writes the marker",
  async (_label, owner) => {
    await fixture()
    const dir = slugDir(root, "0001-a")
    await mkdir(dir, { recursive: true })
    const lock = join(dir, "run.lock")
    await writeFile(lock, owner)
    await utimes(lock, OLD_LOCK_TIME, OLD_LOCK_TIME)
    await expect(runLockIsLive(root, "0001-a")).rejects.toThrow("refused: cannot")
    await requestStop(root, "0001-a", "kill-switch")
    expect(await stopRequestReason(root, "0001-a")).toBe(
      `stop requested from the /${STOP_COMMAND_NAME} kill switch`,
    )
    // Acquisition still fails closed on the indeterminate lock rather than replacing it.
    await expect(acquireLock(root, "0001-a")).rejects.toThrow("refused: cannot")
  },
)

test("parseLockOwner keeps a valid pid, a JSON failure and an ownerless record distinct", () => {
  expect(parseLockOwner(JSON.stringify({ pid: 42 }))).toEqual({ pid: 42 })
  const corrupt = parseLockOwner("{not json")
  expect("parseError" in corrupt && corrupt.parseError instanceof SyntaxError).toBe(true)
  for (const text of ["null", "[]", '{"pid":0}', '{"pid":-1}', '{"pid":1.5}', '{"pid":"7"}']) {
    expect(parseLockOwner(text)).toEqual({ ownerless: true })
  }
  expect(parseLockOwner(JSON.stringify({ pid: Number.MAX_SAFE_INTEGER + 1 }))).toEqual({
    ownerless: true,
  })
})

test("an old indeterminate run lock throws its exact cause while a young one stays live", async () => {
  await fixture()
  const dir = slugDir(root, "0001-a")
  await mkdir(dir, { recursive: true })
  const lock = join(dir, "run.lock")
  await writeFile(lock, "{not json")
  expect(await runLockIsLive(root, "0001-a")).toBe(true)
  await utimes(lock, OLD_LOCK_TIME, OLD_LOCK_TIME)
  const parse = await runLockIsLive(root, "0001-a").catch((error: unknown) => error)
  expect(parse).toBeInstanceOf(Error)
  expect((parse as Error).message).toStartWith(`refused: cannot parse owner of ${lock} (`)
  expect((parse as Error).message).toEndWith("); if no run is active, remove it")
  expect((parse as Error).cause).toBeInstanceOf(SyntaxError)
  await writeFile(lock, JSON.stringify({ pid: "none" }))
  await utimes(lock, OLD_LOCK_TIME, OLD_LOCK_TIME)
  await expect(runLockIsLive(root, "0001-a")).rejects.toThrow(
    `refused: cannot determine owner of ${lock}; if no run is active, remove it`,
  )
})

test("pidIsLive reports a running process as live and a reaped child as dead", async () => {
  expect(pidIsLive(process.pid)).toBe(true)
  const child = Bun.spawn(["true"], { stdout: "ignore", stderr: "ignore" })
  await child.exited
  expect(pidIsLive(child.pid)).toBe(false)
})

test("acquiring the lock clears a leftover marker but a stop sent once the lock exists survives", async () => {
  await fixture()
  await mkdir(slugDir(root, "0001-a"), { recursive: true })
  await writeFile(stopRequestPath(root, "0001-a"), "leftover\n")
  const release = await acquireLock(root, "0001-a")
  try {
    expect(await Bun.file(stopRequestPath(root, "0001-a")).exists()).toBe(false)
    await requestStop(root, "0001-a", "dashboard")
  } finally {
    await release()
  }
  expect(await Bun.file(stopRequestPath(root, "0001-a")).exists()).toBe(true)
})

test("a stop marker names the route that wrote it, and a legacy marker stays a stop", async () => {
  await fixture()
  expect(await stopRequestReason(root, "0001-a")).toBeUndefined()
  expect(stopRequestReasonSync(root, "0001-a")).toBeUndefined()
  const release = await acquireLock(root, "0001-a")
  try {
    const expected: Record<StopSource, string> = {
      dashboard: "stop requested from the dashboard",
      chat: `stop requested from /${STOP_PLAN_COMMAND_TEXT.name}`,
      "kill-switch": `stop requested from the /${STOP_COMMAND_NAME} kill switch`,
    }
    await forEachSequentially(STOP_SOURCES, async (source) => {
      await requestStop(root, "0001-a", source)
      expect(await stopRequestReason(root, "0001-a")).toBe(expected[source])
      expect(stopRequestReasonSync(root, "0001-a")).toBe(expected[source])
      expect(isStopRequestReason(expected[source])).toBe(true)
    })
  } finally {
    await release()
  }
  await forEachSequentially(
    ["1700000000000\n", "", '{"source":"elsewhere"}', "null"],
    async (legacy) => {
      await writeFile(stopRequestPath(root, "0001-a"), legacy)
      expect(await stopRequestReason(root, "0001-a")).toBe(UNATTRIBUTED_STOP_REASON)
      expect(stopRequestReasonSync(root, "0001-a")).toBe(UNATTRIBUTED_STOP_REASON)
    },
  )
  expect(isStopRequestReason("interrupted: plugin unloaded")).toBe(false)
})

test("stopRequested and stopRequestReason agree on missing, present and unreadable markers", async () => {
  await fixture()
  expect(await stopRequested(root, "0001-a")).toBe(false)
  expect(await stopRequestReason(root, "0001-a")).toBeUndefined()
  const release = await acquireLock(root, "0001-a")
  try {
    await requestStop(root, "0001-a", "chat")
    expect(await stopRequested(root, "0001-a")).toBe(true)
    expect(await stopRequestReason(root, "0001-a")).toBe(
      `stop requested from /${STOP_PLAN_COMMAND_TEXT.name}`,
    )
  } finally {
    await release()
  }
  // A run directory that is a regular file makes the marker unreadable with ENOTDIR,
  // which both checks must count as an unattributed stop rather than as no stop.
  await mkdir(join(root, ".makina", "factory"), { recursive: true })
  await writeFile(slugDir(root, "0002-b"), "not a directory\n")
  expect(await stopRequested(root, "0002-b")).toBe(true)
  expect(await stopRequestReason(root, "0002-b")).toBe(UNATTRIBUTED_STOP_REASON)
  expect(stopRequestReasonSync(root, "0002-b")).toBe(UNATTRIBUTED_STOP_REASON)
})

test("concurrent polls only ever see no marker or a fully attributed marker", async () => {
  await fixture()
  const release = await acquireLock(root, "0001-a")
  try {
    const observed = new Set<string | undefined>()
    let writing = true
    const writes = (async () => {
      await forEachSequentially(Array.from({ length: STOP_MARKER_WRITES }), () =>
        requestStop(root, "0001-a", "dashboard"),
      )
      writing = false
    })()
    const poll = async (): Promise<void> => {
      observed.add(await stopRequestReason(root, "0001-a"))
      observed.add(stopRequestReasonSync(root, "0001-a"))
      if (writing) {
        await poll()
      }
    }
    await Promise.all([writes, poll()])
    expect([...observed].every((reason) => reason !== UNATTRIBUTED_STOP_REASON)).toBe(true)
    expect(observed.has("stop requested from the dashboard")).toBe(true)
    expect(
      (await readdir(slugDir(root, "0001-a"))).filter((name) => name.endsWith(".tmp")),
    ).toEqual([])
  } finally {
    await release()
  }
})

test("a failed stop marker replacement removes its temporary file and rethrows", async () => {
  await fixture()
  const release = await acquireLock(root, "0001-a")
  try {
    // A non-empty directory at the marker path makes the final rename fail.
    await mkdir(join(stopRequestPath(root, "0001-a"), "occupied"), { recursive: true })
    await expect(requestStop(root, "0001-a", "dashboard")).rejects.toThrow()
    expect(
      (await readdir(slugDir(root, "0001-a"))).filter((name) => name.endsWith(".tmp")),
    ).toEqual([])
  } finally {
    await release()
  }
})

const SCAFFOLD_IGNORE = "/*\n!/.gitignore\n"

async function repository(): Promise<void> {
  await fixture()
  await initTestRepository(root)
}

test("a committed nested scaffold already covers factory state and settings", async () => {
  await repository()
  await mkdir(join(root, ".makina"), { recursive: true })
  await writeFile(join(root, ".makina", ".gitignore"), SCAFFOLD_IGNORE)
  await commitAll(root, "chore: scaffold makina")
  expect(await ensureGitignore(root)).toBe(false)
  expect(await Bun.file(join(root, ".gitignore")).exists()).toBe(false)
})

test("a legacy scaffold exception is repaired before coverage is evaluated", async () => {
  await repository()
  await mkdir(join(root, ".makina"), { recursive: true })
  await writeFile(join(root, ".makina", ".gitignore"), `${SCAFFOLD_IGNORE}!/factory.toml\n`)
  await commitAll(root, "chore: scaffold makina")
  expect(await ensureGitignore(root)).toBe(true)
  expect(await readFile(join(root, ".makina", ".gitignore"), "utf8")).toBe(SCAFFOLD_IGNORE)
  expect(await Bun.file(join(root, ".gitignore")).exists()).toBe(false)
})

test("untracked or per-user ignore sources do not count as shared coverage", async () => {
  await repository()
  await mkdir(join(root, ".makina"), { recursive: true })
  await writeFile(join(root, ".makina", ".gitignore"), SCAFFOLD_IGNORE)
  await mkdir(join(root, ".git", "info"), { recursive: true })
  await writeFile(join(root, ".git", "info", "exclude"), "/.makina/\n")
  expect(await ensureGitignore(root)).toBe(true)
  const text = await readFile(join(root, ".gitignore"), "utf8")
  expect(text).toContain("/.makina/factory/")
  expect(text).toContain("/.makina/factory.toml")
})

test.each(["/.makina", ".makina", "/.makina/", ".makina/"])(
  "a whole-directory rule %s covers the local settings without a redundant rule",
  async (rule) => {
    await repository()
    await writeFile(join(root, ".gitignore"), `${rule}\n`)
    expect(await ensureGitignore(root)).toBe(false)
    expect(await readFile(join(root, ".gitignore"), "utf8")).toBe(`${rule}\n`)
  },
)

test.each(["/.makina/factory/", ".makina/factory"])(
  "a factory-state rule %s beside the settings rule needs nothing appended",
  async (rule) => {
    await repository()
    await writeFile(join(root, ".gitignore"), `${rule}\n/.makina/factory.toml\n`)
    expect(await ensureGitignore(root)).toBe(false)
  },
)

test("missing state and settings rules are appended once", async () => {
  await repository()
  await writeFile(join(root, ".gitignore"), "target/\n")
  expect(await ensureGitignore(root)).toBe(true)
  const text = await readFile(join(root, ".gitignore"), "utf8")
  expect(text).toContain("/.makina/factory/")
  expect(text).toContain("/.makina/factory.toml")
  expect(await ensureGitignore(root)).toBe(false)
})

test("local factory settings never mark a checkout dirty", async () => {
  await repository()
  await ensureGitignore(root)
  await commitAll(root, "chore: ignore factory settings")
  await mkdir(join(root, ".makina"), { recursive: true })
  await writeFile(join(root, ".makina", "factory.toml"), 'base_branch = "main"\n')
  expect(await statusClean(root)).toBe(true)
  await writeFile(join(root, "README.md"), "real change\n")
  expect(await statusClean(root)).toBe(false)
})

test("a negated committed rule leaves the settings uncovered", async () => {
  await repository()
  await writeFile(join(root, ".gitignore"), "/.makina/factory/\n.makina/*\n!.makina/factory.toml\n")
  await commitAll(root, "chore: ignore rules")
  expect(await ensureGitignore(root)).toBe(true)
  expect(await readFile(join(root, ".gitignore"), "utf8")).toEndWith("/.makina/factory.toml\n")
})
