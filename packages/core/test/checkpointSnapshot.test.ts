import { expect, test } from "bun:test"
import { mkdir, readdir, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  CHECKPOINT_FILE,
  loadCheckpoint,
  saveCheckpoint,
  slugDir,
  taskState,
} from "../src/checkpoint.ts"
import { CHECKPOINT_PHASES, type Checkpoint, TASK_STAGES } from "../src/checkpointTypes.ts"
import { ORCHESTRATOR_SESSION_ID_KEY, REVIEWER_SESSION_ID_KEY } from "../src/externalKeys.ts"
import { PERMISSION_MODULUS, PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE } from "../src/fsPath.ts"
import { forEachSequentially } from "../src/sequential.ts"
import { baseCheckpoint, COMMIT_OID_LENGTH, SHA256_OID_LENGTH } from "./checkpointFixtures.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-checkpoint-")
let root = ""

test.each<Record<string, unknown>>([
  { developerFailureCount: -1 },
  { developerFailureCount: "1" },
  { architectCorrections: -1 },
  { architectCorrections: "1" },
  { consultations: -1 },
  { consultations: "1" },
  { toolchainAmendments: "1" },
  { toolchainAmendments: -1 },
  { architectTakenOver: "yes" },
  { developerFailures: {} },
  { developerFailures: [null] },
  { developerFailures: [{ stage: "land", instructions: "", report: "", evidence: "" }] },
  {
    developerFailures: [
      { stage: "develop", instructions: "", report: "", evidence: "", consultation: 1 },
    ],
  },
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
  root = await scratch()
  const checkpoint = baseCheckpoint(root, { phase: "running" })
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
  { tokenStages: { wizard: TOKEN_TALLY } },
  { tokenStages: { developer: { ...TOKEN_TALLY, input: -1 } } },
  { tokenStages: 7 },
])("malformed task timing or token state is refused: %j", async (invalid) => {
  root = await scratch()
  const checkpoint = baseCheckpoint(root, { phase: "running" })
  Object.assign(taskState(checkpoint, "a"), invalid)
  await saveCheckpoint(root, checkpoint)
  await expect(loadCheckpoint(root, checkpoint.slug)).rejects.toThrow("invalid factory checkpoint")
})

test.each([
  { integrationTokens: { ...TOKEN_TALLY, cacheWrite: -1 } },
  { integrationTokens: 7 },
  { integrationTokenStages: { wizard: TOKEN_TALLY } },
  { integrationTokenStages: { "integration-fix": { input: 1 } } },
])("malformed integration token state is refused: %j", async (invalid) => {
  root = await scratch()
  await saveCheckpoint(root, baseCheckpoint(root, invalid as unknown as Partial<Checkpoint>))
  await expect(loadCheckpoint(root, "0001-a")).rejects.toThrow("invalid factory checkpoint")
})

test("task timing and token tallies survive a snapshot round trip", async () => {
  root = await scratch()
  const stages = { developer: TOKEN_TALLY }
  const checkpoint = baseCheckpoint(root, {
    integrationTokens: TOKEN_TALLY,
    integrationTokenStages: { "integration-review": TOKEN_TALLY },
  })
  Object.assign(taskState(checkpoint, "a"), {
    startedAt: 5,
    finishedAt: 9,
    tokens: TOKEN_TALLY,
    tokenStages: stages,
  })
  await saveCheckpoint(root, checkpoint)
  const loaded = await loadCheckpoint(root, "0001-a")
  expect(loaded?.tasks.a).toMatchObject({
    startedAt: 5,
    finishedAt: 9,
    tokens: TOKEN_TALLY,
    tokenStages: stages,
  })
  expect(loaded?.integrationTokens).toEqual(TOKEN_TALLY)
  expect(loaded?.integrationTokenStages).toEqual({ "integration-review": TOKEN_TALLY })
})

test.each(["main", "abc1234", "-x"])(
  "a checkpoint base that is not a full object ID is refused: %s",
  async (base) => {
    root = await scratch()
    await saveCheckpoint(root, baseCheckpoint(root, { base }))
    await expect(loadCheckpoint(root, "0001-a")).rejects.toThrow("invalid factory checkpoint")
  },
)

test("landing OIDs and session IDs survive a snapshot round trip", async () => {
  root = await scratch()
  const checkpoint = baseCheckpoint(root)
  checkpoint.planApproved = "c".repeat(COMMIT_OID_LENGTH)
  checkpoint.invokingSessionID = "invoking"
  Object.assign(taskState(checkpoint, "a"), {
    landingOid: "d".repeat(SHA256_OID_LENGTH),
    [REVIEWER_SESSION_ID_KEY]: "reviewer",
    [ORCHESTRATOR_SESSION_ID_KEY]: "orchestrator",
  })
  await saveCheckpoint(root, checkpoint)
  const loaded = await loadCheckpoint(root, "0001-a")
  expect(loaded?.planApproved).toBe(checkpoint.planApproved)
  expect(loaded?.invokingSessionID).toBe("invoking")
  expect(loaded?.tasks.a).toMatchObject({
    landingOid: "d".repeat(SHA256_OID_LENGTH),
    [REVIEWER_SESSION_ID_KEY]: "reviewer",
    [ORCHESTRATOR_SESSION_ID_KEY]: "orchestrator",
  })
})

test("gate corrections survive a snapshot round trip", async () => {
  root = await scratch()
  const checkpoint = baseCheckpoint(root)
  taskState(checkpoint, "a").gateCorrections = 2
  await saveCheckpoint(root, checkpoint)
  const loaded = await loadCheckpoint(root, "0001-a")
  expect(loaded?.tasks.a?.gateCorrections).toBe(2)
})

test.each([
  [
    "a malformed final gate fingerprint",
    (checkpoint: Checkpoint) => {
      checkpoint.finalGateFingerprint = "not a digest"
    },
  ],
  [
    "a negative gate correction count",
    (checkpoint: Checkpoint) => {
      taskState(checkpoint, "a").gateCorrections = -1
    },
  ],
])("%s is refused without changing the saved run", async (_label, corrupt) => {
  root = await scratch()
  const checkpoint = baseCheckpoint(root)
  corrupt(checkpoint)
  await saveCheckpoint(root, checkpoint)
  const file = Bun.file(join(slugDir(root, checkpoint.slug), CHECKPOINT_FILE))
  const saved = await file.text()
  await expect(loadCheckpoint(root, "0001-a")).rejects.toThrow("invalid factory checkpoint")
  expect(await file.text()).toBe(saved)
})

test("every declared phase and task stage loads back from a saved checkpoint", async () => {
  root = await scratch()
  const checkpoint = baseCheckpoint(root)
  for (const stage of TASK_STAGES) {
    taskState(checkpoint, stage).stage = stage
  }
  // A run in review must name its request; a delivery record is sound in every other phase too.
  checkpoint.delivery = {
    forge: "github",
    number: 1,
    url: "https://github.com/owner/name/pull/1",
    branch: "plan/0001-a",
    head: "d".repeat(COMMIT_OID_LENGTH),
    rounds: 0,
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
  root = await scratch()
  const checkpoint = baseCheckpoint(root)
  Object.assign(taskState(checkpoint, "a"), { stage: "constructor" })
  await saveCheckpoint(root, checkpoint)
  await expect(loadCheckpoint(root, "0001-a")).rejects.toThrow("invalid factory checkpoint")
})

test("a durable snapshot leaves no temporary files behind and stays private", async () => {
  root = await scratch()
  await saveCheckpoint(root, baseCheckpoint(root))
  expect(await readdir(slugDir(root, "0001-a"))).toEqual(["state.json"])
  expect((await stat(slugDir(root, "0001-a"))).mode % PERMISSION_MODULUS).toBe(
    PRIVATE_DIRECTORY_MODE,
  )
  expect(
    (await stat(join(slugDir(root, "0001-a"), CHECKPOINT_FILE))).mode % PERMISSION_MODULUS,
  ).toBe(PRIVATE_FILE_MODE)
})

test("an unparsable snapshot reports the parser message without a class prefix and keeps the cause", async () => {
  root = await scratch()
  await mkdir(slugDir(root, "0001-a"), { recursive: true })
  await writeFile(join(slugDir(root, "0001-a"), "state.json"), "broken json")
  const error = (await loadCheckpoint(root, "0001-a").catch((caught: unknown) => caught)) as Error
  expect(error.message).toStartWith("refused: invalid factory checkpoint at ")
  expect(error.message).not.toContain("SyntaxError")
  expect(error.cause).toBeInstanceOf(SyntaxError)
})
