/** Read-only admission and host preservation of interrupted integration edits. */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint, saveCheckpoint, slugDir } from "../src/checkpoint.ts"
import { acquireLock } from "../src/checkpointLock.ts"
import { parseFactoryConfig } from "../src/config.ts"
import { MERGED_AS_KEY } from "../src/externalKeys.ts"
import { gitOk, shortOid } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { noop } from "../src/noop.ts"
import { loadPlan } from "../src/plan.ts"
import { withFrontmatter } from "../src/planFrontmatter.ts"
import { recoverFactoryRun } from "../src/recover.ts"
import { verifiedExecutionBaseline, verifyFactoryRunAdmission } from "../src/recoverAdmission.ts"
import { preserveIntegrationEdits } from "../src/recoverPreserve.ts"
import { removeFixtures } from "./execution.ts"
import {
  completedFixture,
  fixture,
  RECOVERY_TEST_TIMEOUT_MS,
  REL,
  recoveryDirectories,
  SLUG,
} from "./recoverFixture.ts"
import { required } from "./required.ts"

setDefaultTimeout(RECOVERY_TEST_TIMEOUT_MS)
afterEach(() => removeFixtures(recoveryDirectories.splice(0)))

test("read-only admission pins interrupted integration edits and host recovery preserves them without accepting or publishing", async () => {
  const h = await completedFixture()
  const head = await revParse(h.path, "HEAD")
  await writeFile(join(h.path, "staging.ts"), "staged-only preserved bytes\n")
  await gitOk(h.path, ["add", "staging.ts"])
  await writeFile(join(h.path, "staging.ts"), "final working bytes\n")
  await writeFile(join(h.path, "preserved.bin"), Buffer.from([0, 1]))
  const state = await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")
  const baseline = await verifiedExecutionBaseline(h.root, h.plan, h.config, noop)
  await baseline.unchanged()
  expect(await revParse(h.path, "HEAD")).toBe(head)
  await writeFile(join(h.path, "preserved.bin"), Buffer.from([1, 0]))
  await expect(baseline.unchanged()).rejects.toThrow("edits changed")
  const release = await acquireLock(h.root, SLUG)
  try {
    const preserved = await preserveIntegrationEdits(h.root, h.plan, h.config)
    expect(preserved).toBe(await revParse(h.path, "HEAD"))
    expect(await gitOk(h.path, ["status", "--porcelain"])).toBe("")
    expect(await readFile(join(h.path, "preserved.bin"))).toEqual(Buffer.from([1, 0]))
    expect(await readFile(join(h.path, "staging.ts"), "utf8")).toBe("final working bytes\n")
    expect(await gitOk(h.path, ["show", "HEAD^:staging.ts"])).toBe("staged-only preserved bytes\n")
    expect(await gitOk(h.path, ["log", "-1", "--format=%s"])).toContain("unaccepted interrupted")
    expect(await preserveIntegrationEdits(h.root, h.plan, h.config)).toBeUndefined()
  } finally {
    await release()
  }
  expect(await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")).toBe(state)
  expect(await revParse(h.root, "HEAD")).toBe(h.published)
  expect((await loadPlan(join(h.root, REL))).tasks.find((task) => task.id === "b")?.status).toBe(
    "todo",
  )
})

test("read-only admission judges the admitted integration commit's records, not a dirty plan-record overlay", async () => {
  const h = await completedFixture()
  const head = await revParse(h.path, "HEAD")
  const record = join(h.path, REL, "tasks/0102-b.md")
  await writeFile(
    record,
    withFrontmatter(await readFile(record, "utf8"), { status: "todo", [MERGED_AS_KEY]: '""' }),
  )
  const baseline = await verifiedExecutionBaseline(h.root, h.plan, h.config, noop)
  expect(baseline.ref).toBe(head)
  const task = baseline.plan.tasks.find((candidate) => candidate.id === "b")
  expect(task?.status).toBe("done")
  expect(task?.mergedAs).toBe(h.checkpoint.tasks.b.landingOid)
  await baseline.unchanged()
  expect(await revParse(h.path, "HEAD")).toBe(head)
})

test("interrupted integration plan-record edits are discarded while implementation edits are preserved", async () => {
  const h = await completedFixture()
  await writeFile(join(h.path, REL, "SCOPE.md"), "changed scope\n")
  await writeFile(join(h.path, REL, "extra.md"), "new record\n")
  await writeFile(join(h.path, "unaccepted.ts"), "preserve this work\n")
  const logs: string[] = []
  const release = await acquireLock(h.root, SLUG)
  try {
    expect(
      await preserveIntegrationEdits(h.root, h.plan, h.config, (line) => logs.push(line)),
    ).toBe(await revParse(h.path, "HEAD"))
    expect(logs.some((line) => line.includes("Discarded unauthorized plan-record edits"))).toBe(
      true,
    )
  } finally {
    await release()
  }
  expect(await readFile(join(h.path, REL, "SCOPE.md"), "utf8")).toBe("# Approved scope\n")
  expect(await Bun.file(join(h.path, REL, "extra.md")).exists()).toBe(false)
  expect(await readFile(join(h.path, "unaccepted.ts"), "utf8")).toBe("preserve this work\n")
  expect(await gitOk(h.path, ["status", "--porcelain"])).toBe("")
})

test("plan-record-only interrupted edits are discarded without an empty preservation commit", async () => {
  const h = await completedFixture()
  const head = await revParse(h.path, "HEAD")
  await writeFile(join(h.path, REL, "SCOPE.md"), "changed scope\n")
  const release = await acquireLock(h.root, SLUG)
  try {
    expect(await preserveIntegrationEdits(h.root, h.plan, h.config)).toBeUndefined()
  } finally {
    await release()
  }
  expect(await revParse(h.path, "HEAD")).toBe(head)
  expect(await readFile(join(h.path, REL, "SCOPE.md"), "utf8")).toBe("# Approved scope\n")
})

test.each([
  "pending",
  "active",
  "wrong-branch",
  "operation",
  "missing-landing",
  "base-dirty",
  "base-branch",
])("interrupted integration recovery fails closed for %s", async (kind) => {
  const h = await completedFixture()
  const before = await revParse(h.path, "HEAD")
  await writeFile(join(h.path, "unaccepted.ts"), "preserve this work\n")
  if (kind === "pending") {
    h.checkpoint.tasks.b.stage = "failed"
  }
  if (kind === "active") {
    h.checkpoint.phase = "integrating"
  }
  if (kind === "wrong-branch") {
    await gitOk(h.path, ["checkout", "-b", "unowned"])
  }
  if (kind === "operation") {
    await writeFile(
      (
        await gitOk(h.path, ["rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD"])
      ).trim(),
      before,
    )
  }
  if (kind === "missing-landing") {
    h.checkpoint.tasks.b.landingOid = undefined
  }
  if (kind === "base-dirty") {
    await writeFile(join(h.root, REL, "notes.md"), "an uncommitted plan record\n")
  }
  if (kind === "base-branch") {
    await gitOk(h.root, ["checkout", "-b", "other-base"])
  }
  await saveCheckpoint(h.root, h.checkpoint)
  await expect(preserveIntegrationEdits(h.root, h.plan, h.config)).rejects.toThrow()
  expect(await revParse(h.path, "HEAD")).toBe(before)
  expect(await readFile(join(h.path, "unaccepted.ts"), "utf8")).toBe("preserve this work\n")
  expect(await revParse(h.root, "HEAD")).toBe(h.published)
})

test.each(["base-dirty", "base-branch"])(
  "base checkout drift (%s) names the preservation phase, not a readiness proof",
  async (kind) => {
    const h = await completedFixture()
    await writeFile(join(h.path, "unaccepted.ts"), "preserve this work\n")
    if (kind === "base-dirty") {
      await writeFile(join(h.root, REL, "notes.md"), "an uncommitted plan record\n")
    }
    if (kind === "base-branch") {
      await gitOk(h.root, ["checkout", "-b", "other-base"])
    }
    const failure = preserveIntegrationEdits(h.root, h.plan, h.config)
    await expect(failure).rejects.toThrow(
      "Execution baseline checkout changed before preserving interrupted integration edits",
    )
    await expect(failure).rejects.not.toThrow("readiness proof")
  },
)

test("ordinary pending-task checkouts remain dirty-admission blockers", async () => {
  const h = await fixture()
  await recoverFactoryRun(h.root, "4")
  await writeFile(join(h.taskPath, "pending.ts"), "unaccepted task work\n")
  const plan = await loadPlan(join(h.root, REL))
  plan.relPath = REL
  await expect(verifyFactoryRunAdmission(h.root, plan, parseFactoryConfig(""))).rejects.toThrow(
    "dirty",
  )
})

test("a dirty task checkout's refusal names its uncommitted paths and the commit on its branch that clears it", async () => {
  const h = await fixture()
  await recoverFactoryRun(h.root, "4")
  await writeFile(join(h.taskPath, "pending.ts"), "a repair's uncommitted proof change\n")
  const plan = await loadPlan(join(h.root, REL))
  plan.relPath = REL
  const failure = verifyFactoryRunAdmission(h.root, plan, parseFactoryConfig(""))
  const branch = await gitOk(h.taskPath, ["branch", "--show-current"])
  await expect(failure).rejects.toThrow("uncommitted change pending.ts")
  await expect(failure).rejects.toThrow(`commit it on ${branch.trim()} in that checkout`)
  await expect(failure).rejects.toThrow("recovery never commits or discards")
})

test.each([
  [
    "a plan gate correction",
    {},
    (at: string) =>
      `a plan gate correction of ${SLUG} that started at ${at} and whose acceptance was not recorded`,
  ],
  [
    "a gate's approved fix",
    { fix: true as const },
    (at: string) =>
      `what a gate's approved fix changed on ${SLUG} at ${at}, which the host neither committed nor removed`,
  ],
])(
  "interrupted integration edits are never committed while the checkpoint records %s under way",
  async (_name, kind, held) => {
    const h = await completedFixture()
    const head = await revParse(h.path, "HEAD")
    h.checkpoint.planCorrection = { kept: head, ...kind }
    await saveCheckpoint(h.root, h.checkpoint)
    await writeFile(join(h.path, "stray.txt"), "what the work under way left\n")
    const release = await acquireLock(h.root, SLUG)
    try {
      await expect(preserveIntegrationEdits(h.root, h.plan, h.config)).rejects.toThrow(
        `refused: ${h.path} may hold ${held(shortOid(head))}, so nothing in it is committed. Return it to ${head} (in ${h.path}: git reset --hard ${head}, then git clean -fd), then run the plan again`,
      )
    } finally {
      await release()
    }
    expect(await revParse(h.path, "HEAD")).toBe(head)
    expect(await gitOk(h.path, ["status", "--porcelain"])).toContain("stray.txt")
  },
)

test("read-only admission pins what a recorded plan gate correction left in the plan checkout while tasks are still pending", async () => {
  const h = await fixture()
  await recoverFactoryRun(h.root, "4")
  await writeFile(join(h.path, "stray.txt"), "what a correction's read-only reviewer left\n")
  const plan = await loadPlan(join(h.root, REL))
  plan.relPath = REL
  const config = parseFactoryConfig("")
  await expect(verifyFactoryRunAdmission(h.root, plan, config)).rejects.toThrow(
    "checkout is dirty and has no resumable integration edits",
  )
  const checkpoint = required(await loadCheckpoint(h.root, SLUG), "the recovered run")
  checkpoint.planCorrection = { kept: await revParse(h.path, "HEAD") }
  await saveCheckpoint(h.root, checkpoint)
  const admission = await verifyFactoryRunAdmission(h.root, plan, config)
  expect(admission.overlay?.value).toBeString()
})

test("staged-only interrupted edits are preserved in one staging commit without a failing empty commit", async () => {
  const h = await completedFixture()
  const head = await revParse(h.path, "HEAD")
  await writeFile(join(h.path, "staged.ts"), "staged-only bytes\n")
  await gitOk(h.path, ["add", "staged.ts"])
  const release = await acquireLock(h.root, SLUG)
  try {
    const preserved = await preserveIntegrationEdits(h.root, h.plan, h.config)
    expect(preserved).toBe(await revParse(h.path, "HEAD"))
  } finally {
    await release()
  }
  expect(await gitOk(h.path, ["log", "-1", "--format=%s"])).toBe(
    "chore: preserve unaccepted integration staging\n",
  )
  expect(await revParse(h.path, "HEAD^")).toBe(head)
  expect(await gitOk(h.path, ["show", "HEAD:staged.ts"])).toBe("staged-only bytes\n")
  expect(await gitOk(h.path, ["status", "--porcelain"])).toBe("")
})
