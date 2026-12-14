/** The record of a plan gate correction under way: what a locked start does with one a run left behind. */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint, saveCheckpoint, slugDir } from "../src/checkpoint.ts"
import { validCheckpoint } from "../src/checkpointValidate.ts"
import { gitOk, shortOid } from "../src/git.ts"
import { branchHead, isAncestor, revParse } from "../src/gitRepository.ts"
import { commitAll } from "../src/gitTree.ts"
import {
  GATE_FIX_SUBJECT_LEAD,
  PLAN_AMENDMENT_SUBJECT_LEAD,
  PLAN_GATE_CORRECTION_SUBJECT,
  settlePlanCorrection,
} from "../src/planCorrectionRecord.ts"
import { recoverFactoryRun } from "../src/recover.ts"
import { forEachSequentially } from "../src/sequential.ts"
import { removeFixtures } from "./execution.ts"
import {
  fixture,
  RECOVERY_TEST_TIMEOUT_MS,
  recoveryDirectories,
  SHA1_HEX_LENGTH,
  SLUG,
} from "./recoverFixture.ts"

setDefaultTimeout(RECOVERY_TEST_TIMEOUT_MS)
afterEach(() => removeFixtures(recoveryDirectories.splice(0)))

type Fixture = Awaited<ReturnType<typeof fixture>>

const PLAN_BRANCH = `plan/${SLUG}`
const STRAY_FILE = "stray-read-only-edit.txt"
const CORRECTED_FILE = "LICENSE-NOTICE"

/** What a correction can leave in the plan checkout when its run ends before a review accepted it. */
const LEFTOVERS = ["nothing", "uncommitted changes", "its commit", "its commit and a stray file"]

/** A saved run whose checkpoint records a plan gate correction that started at the plan checkout's head. */
async function recordedCorrection(): Promise<Fixture> {
  const h = await fixture()
  h.checkpoint.planCorrection = { kept: h.oldHead }
  await saveCheckpoint(h.root, h.checkpoint)
  return h
}

/** Leave `leftover` of {@link LEFTOVERS} in the plan checkout, as the correction's architect and reviewer would. */
async function leave(h: Fixture, leftover: string): Promise<void> {
  if (leftover.includes("its commit")) {
    await writeFile(join(h.path, CORRECTED_FILE), "notice\n")
    await commitAll(h.path, PLAN_GATE_CORRECTION_SUBJECT)
  }
  if (leftover === "uncommitted changes") {
    await writeFile(join(h.path, CORRECTED_FILE), "notice\n")
  }
  if (leftover.includes("stray") || leftover === "uncommitted changes") {
    await writeFile(join(h.path, STRAY_FILE), "an edit a read-only role must not make\n")
  }
}

/** The saved checkpoint's bytes, to prove a refusal changed nothing. */
function savedState(h: Fixture): Promise<string> {
  return readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")
}

test("a saved run that records no correction is left as it is", async () => {
  const h = await fixture()
  await writeFile(join(h.path, STRAY_FILE), "a person's own edit\n")
  expect(await settlePlanCorrection(h.root, h.checkpoint)).toBeUndefined()
  expect(await Bun.file(join(h.path, STRAY_FILE)).exists()).toBe(true)
  expect(await revParse(h.path, "HEAD")).toBe(h.oldHead)
})

test.each(LEFTOVERS)(
  "a recorded correction that left %s is discarded: the plan checkout is clean at the head it started from and the record is cleared",
  async (leftover) => {
    const h = await recordedCorrection()
    await leave(h, leftover)
    expect(await settlePlanCorrection(h.root, h.checkpoint)).toBe(
      `${PLAN_BRANCH} is back at ${shortOid(h.oldHead)}, the commit a plan gate correction started from: its run ended before the acceptance of that correction was recorded, so nothing of it is kept`,
    )
    expect(await revParse(h.path, "HEAD")).toBe(h.oldHead)
    expect(await gitOk(h.path, ["status", "--porcelain"])).toBe("")
    expect((await loadCheckpoint(h.root, SLUG))?.planCorrection).toBeUndefined()
  },
)

test.each([
  ["a commit that is not the correction's", ["chore: a person's own commit"]],
  ["a commit after the correction's", [PLAN_GATE_CORRECTION_SUBJECT, "chore: record landing of b"]],
])(
  "a plan branch that holds %s after the recorded head is refused and nothing is changed",
  async (_name, subjects) => {
    const h = await recordedCorrection()
    await forEachSequentially(subjects, async (subject, index) => {
      await writeFile(join(h.path, `kept-${index}.txt`), "work the host must not discard\n")
      await commitAll(h.path, subject)
    })
    await writeFile(join(h.path, STRAY_FILE), "uncommitted\n")
    const head = await revParse(h.path, "HEAD")
    const state = await savedState(h)
    await expect(settlePlanCorrection(h.root, h.checkpoint)).rejects.toThrow(
      `refused: a plan gate correction of ${SLUG} started at ${shortOid(h.oldHead)} and its run ended before the acceptance of that correction was recorded, but ${PLAN_BRANCH} is now at ${shortOid(head)}, which is neither that commit nor the one commit the host made on it for the correction's review, so the host discards nothing there; nothing was changed. Keep what you need from ${PLAN_BRANCH}, return it to ${h.oldHead} (in ${h.path}: git reset --hard ${h.oldHead}, then git clean -fd), then run the plan again`,
    )
    expect(await revParse(h.path, "HEAD")).toBe(head)
    expect(await Bun.file(join(h.path, STRAY_FILE)).exists()).toBe(true)
    expect(await savedState(h)).toBe(state)
  },
)

test("a correction commit whose acceptance was not saved is returned at the next start, and the note says the acceptance was not recorded", async () => {
  const h = await recordedCorrection()
  await leave(h, "its commit")
  expect(await settlePlanCorrection(h.root, h.checkpoint)).toBe(
    `${PLAN_BRANCH} is back at ${shortOid(h.oldHead)}, the commit a plan gate correction started from: its run ended before the acceptance of that correction was recorded, so nothing of it is kept`,
  )
  expect(await revParse(h.path, "HEAD")).toBe(h.oldHead)
  expect((await loadCheckpoint(h.root, SLUG))?.planCorrection).toBeUndefined()
})

test("a recorded correction whose plan checkout is gone is discarded from the plan branch itself", async () => {
  const h = await recordedCorrection()
  await leave(h, "its commit")
  await gitOk(h.root, ["worktree", "remove", "--force", h.path])
  expect(await settlePlanCorrection(h.root, h.checkpoint)).toContain("is back at")
  expect(await branchHead(h.root, PLAN_BRANCH)).toBe(h.oldHead)
  expect((await loadCheckpoint(h.root, SLUG))?.planCorrection).toBeUndefined()
})

test("a plan branch without its checkout that holds more than the correction is refused with the branch's own remedy", async () => {
  const h = await recordedCorrection()
  await writeFile(join(h.path, "kept.txt"), "work the host must not discard\n")
  const head = await commitAll(h.path, "chore: a person's own commit")
  await gitOk(h.root, ["worktree", "remove", "--force", h.path])
  await expect(settlePlanCorrection(h.root, h.checkpoint)).rejects.toThrow(
    `return it to ${h.oldHead} (git branch -f ${PLAN_BRANCH} ${h.oldHead}), then run the plan again`,
  )
  expect(await branchHead(h.root, PLAN_BRANCH)).toBe(head)
})

test("recovery returns the plan checkout from a recorded correction before it advances any checkout", async () => {
  const h = await recordedCorrection()
  await leave(h, "its commit and a stray file")
  const report = await recoverFactoryRun(h.root, "4")
  expect(report).toContain(`${PLAN_BRANCH} is back at ${shortOid(h.oldHead)}`)
  expect(await gitOk(h.path, ["log", "--format=%s", "HEAD"])).not.toContain(
    PLAN_GATE_CORRECTION_SUBJECT,
  )
  expect(await gitOk(h.path, ["status", "--porcelain"])).toBe("")
  expect(await Bun.file(join(h.path, CORRECTED_FILE)).exists()).toBe(false)
  expect(await isAncestor(h.root, h.oldHead, await revParse(h.path, "HEAD"))).toBe(true)
  expect((await loadCheckpoint(h.root, SLUG))?.planCorrection).toBeUndefined()
})

test("recovery refuses a plan branch that holds more than the recorded correction and advances nothing", async () => {
  const h = await recordedCorrection()
  await writeFile(join(h.path, "kept.txt"), "work the host must not discard\n")
  const head = await commitAll(h.path, "chore: a person's own commit")
  const taskHead = await revParse(h.taskPath, "HEAD")
  const state = await savedState(h)
  await expect(recoverFactoryRun(h.root, "4")).rejects.toThrow(
    "so the host discards nothing there; nothing was changed",
  )
  expect(await revParse(h.path, "HEAD")).toBe(head)
  expect(await revParse(h.taskPath, "HEAD")).toBe(taskHead)
  expect(await savedState(h)).toBe(state)
})

/** The subject of the commit of the approved fix of the gate `style`. */
const FIX_SUBJECT = `${GATE_FIX_SUBJECT_LEAD}'style'`

/** A saved run whose checkpoint records that the host ran a gate's fix at the plan checkout's head. */
async function recordedFix(): Promise<Fixture> {
  const h = await fixture()
  h.checkpoint.planCorrection = { kept: h.oldHead, fix: true }
  await saveCheckpoint(h.root, h.checkpoint)
  return h
}

test.each([
  ["uncommitted changes", undefined],
  ["its commit and uncommitted changes", FIX_SUBJECT],
])("a recorded gate fix that left %s is discarded and told as a fix", async (_name, subject) => {
  const h = await recordedFix()
  if (subject !== undefined) {
    await writeFile(join(h.path, CORRECTED_FILE), "formatted\n")
    await commitAll(h.path, subject)
  }
  await writeFile(join(h.path, STRAY_FILE), "what a fix wrote\n")
  expect(await settlePlanCorrection(h.root, h.checkpoint)).toBe(
    `${PLAN_BRANCH} is back at ${shortOid(h.oldHead)}, the commit the host ran a gate's approved fix on: its run ended before what the fix changed was committed or removed, so nothing of it is kept`,
  )
  expect(await revParse(h.path, "HEAD")).toBe(h.oldHead)
  expect(await gitOk(h.path, ["status", "--porcelain"])).toBe("")
  expect((await loadCheckpoint(h.root, SLUG))?.planCorrection).toBeUndefined()
})

test("a recorded gate fix does not discard a correction's commit: the branch is refused as a fix's and nothing is changed", async () => {
  const h = await recordedFix()
  await leave(h, "its commit")
  const head = await revParse(h.path, "HEAD")
  const state = await savedState(h)
  await expect(settlePlanCorrection(h.root, h.checkpoint)).rejects.toThrow(
    `refused: the host ran a gate's approved fix on ${SLUG} at ${shortOid(h.oldHead)} and its run ended before what the fix changed was committed or removed, but ${PLAN_BRANCH} is now at ${shortOid(head)}, which is neither that commit nor the one commit the host made on it of what the fix changed, so the host discards nothing there; nothing was changed. Keep what you need from ${PLAN_BRANCH}, return it to ${h.oldHead} (in ${h.path}: git reset --hard ${h.oldHead}, then git clean -fd), then run the plan again`,
  )
  expect(await revParse(h.path, "HEAD")).toBe(head)
  expect(await savedState(h)).toBe(state)
})

test("a recorded correction does not discard a gate fix's commit", async () => {
  const h = await recordedCorrection()
  await writeFile(join(h.path, CORRECTED_FILE), "formatted\n")
  const head = await commitAll(h.path, FIX_SUBJECT)
  await expect(settlePlanCorrection(h.root, h.checkpoint)).rejects.toThrow(
    "so the host discards nothing there; nothing was changed",
  )
  expect(await revParse(h.path, "HEAD")).toBe(head)
})

/** A full object id, as a checkpoint must hold one. */
const OBJECT_ID = "a".repeat(SHA1_HEX_LENGTH)

test.each([
  ["a full object id", { kept: OBJECT_ID }, true],
  ["a full object id of a gate fix", { kept: OBJECT_ID, fix: true }, true],
  ["a full object id of an amendment", { kept: OBJECT_ID, amendment: true }, true],
  ["a fix that is not one", { kept: OBJECT_ID, fix: false }, false],
  ["an amendment that is also a fix", { kept: OBJECT_ID, fix: true, amendment: true }, false],
  ["a branch name", { kept: "main" }, false],
  ["no head", {}, false],
  ["an unknown key", { kept: OBJECT_ID, commit: OBJECT_ID }, false],
  ["a string", OBJECT_ID, false],
])(
  "a checkpoint whose correction record holds %s validates: %p",
  async (_name, planCorrection, valid) => {
    const { checkpoint } = await fixture()
    // A checkpoint an older version wrote has no record and still validates.
    expect(validCheckpoint(structuredClone(checkpoint), SLUG)).toBe(true)
    expect(validCheckpoint({ ...structuredClone(checkpoint), planCorrection }, SLUG)).toBe(valid)
  },
)

test("a recorded amendment commit and uncommitted work are discarded and told as an amendment", async () => {
  const h = await fixture()
  h.checkpoint.planCorrection = { kept: h.oldHead, amendment: true }
  await saveCheckpoint(h.root, h.checkpoint)
  await writeFile(join(h.path, CORRECTED_FILE), "amended\n")
  await commitAll(h.path, `${PLAN_AMENDMENT_SUBJECT_LEAD}0101`)
  await writeFile(join(h.path, STRAY_FILE), "unfinished\n")
  expect(await settlePlanCorrection(h.root, h.checkpoint)).toBe(
    `${PLAN_BRANCH} is back at ${shortOid(h.oldHead)}, the commit a plan amendment started from: its run ended before the amendment settled, so nothing of it is kept`,
  )
  expect(await revParse(h.path, "HEAD")).toBe(h.oldHead)
  expect(await gitOk(h.path, ["status", "--porcelain"])).toBe("")
  expect((await loadCheckpoint(h.root, SLUG))?.planCorrection).toBeUndefined()
})
