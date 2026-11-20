/** Recovery of a saved run whose recorded commits a history rewrite deleted from the repository. */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { readdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint, saveCheckpoint, slugDir } from "../src/checkpoint.ts"
import { MERGED_AS_KEY } from "../src/externalKeys.ts"
import { gitOk } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { commitAll } from "../src/gitTree.ts"
import { loadPlan } from "../src/plan.ts"
import { withFrontmatter } from "../src/planFrontmatter.ts"
import { recoverFactoryRun, recoverRepairedRun } from "../src/recover.ts"
import { verifyFactoryRunRecovery } from "../src/recoverVerify.ts"
import { removeFixtures } from "./execution.ts"
import {
  fixture,
  packet,
  RECOVERY_TEST_TIMEOUT_MS,
  REL,
  recoveryDirectories,
  SHA1_HEX_LENGTH,
  SLUG,
} from "./recoverFixture.ts"
import { required } from "./required.ts"

setDefaultTimeout(RECOVERY_TEST_TIMEOUT_MS)
afterEach(() => removeFixtures(recoveryDirectories.splice(0)))

const absentOid = (digit: string) => digit.repeat(SHA1_HEX_LENGTH)
const VANISHED_BASE = absentOid("b")
const VANISHED_LANDING = absentOid("a")
const VANISHED_AMENDMENT = absentOid("d")

/**
 * The fixture's run after a rewrite: its integration branch holds the host's own landing of
 * task `a` (a merge of the task revision, then the record carrying the pre-rewrite `merged_as`),
 * while the saved base and that landing name commits no repository holds any more.
 */
async function rewrittenFixture(landingSubject = "chore: land task a") {
  const h = await fixture()
  await gitOk(h.path, ["switch", "-q", "-c", "side-a"])
  await writeFile(join(h.path, "a.ts"), "export const a = true\n")
  const revision = await commitAll(h.path, "feat: a")
  await gitOk(h.path, ["switch", "-q", `plan/${SLUG}`])
  await gitOk(h.path, ["merge", "--no-ff", "-q", "side-a", "-m", landingSubject])
  await gitOk(h.path, ["branch", "-D", "side-a"])
  await writeFile(
    join(h.path, REL, "tasks/0101-a.md"),
    withFrontmatter(packet("a"), {
      status: "done",
      [MERGED_AS_KEY]: JSON.stringify(VANISHED_LANDING),
    }),
  )
  await commitAll(h.path, "chore: record landing of a")
  h.checkpoint.base = VANISHED_BASE
  required(h.checkpoint.tasks.a, "h checkpoint tasks a").landingOid = VANISHED_LANDING
  await saveCheckpoint(h.root, h.checkpoint)
  return { ...h, revision }
}

test("recovery re-pins a saved base and re-derives landings that a history rewrite deleted", async () => {
  const h = await rewrittenFixture()
  const report = await recoverFactoryRun(h.root, "4")
  expect(report).toContain(`the saved base ${VANISHED_BASE} no longer exists`)
  expect(report).toContain(
    `1 deleted task landing re-derived from the landing merges on plan/${SLUG}`,
  )
  const saved = required(await loadCheckpoint(h.root, SLUG), "saved checkpoint")
  expect(saved.base).toBe(h.published)
  expect(saved.tasks.a?.landingOid).toBe(h.revision)
  await gitOk(h.path, ["merge-base", "--is-ancestor", h.revision, "HEAD"])
  await gitOk(h.path, ["merge-base", "--is-ancestor", h.published, "HEAD"])
  const records = await loadPlan(join(h.path, REL))
  expect(records.tasks.map((task) => `${task.status} ${task.mergedAs ?? ""}`)[0]).toBe(
    `done ${h.revision}`,
  )
  const backups = (await readdir(slugDir(h.root, SLUG))).filter((name) =>
    name.startsWith("recovery-"),
  )
  const backup = JSON.parse(
    await readFile(join(slugDir(h.root, SLUG), required(backups[0], "backup name")), "utf8"),
  )
  expect(backup.checkpoint.base).toBe(VANISHED_BASE)
  expect(backup.checkpoint.tasks.a.landingOid).toBe(VANISHED_LANDING)
  await verifyFactoryRunRecovery(h.root, SLUG)
})

/**
 * The fixture's run after a plan-branch rebase: the task revision still exists on its own
 * branch, but the plan branch replayed it as a patch-equivalent commit (a cherry-pick) that its
 * task packet names as `merged_as`, so the checkpoint's saved landing is no longer an ancestor.
 */
async function rebasedFixture(recordedLanding: (replayed: string, claim: string) => string) {
  const h = await fixture()
  await gitOk(h.path, ["switch", "-q", "-c", "side-a"])
  await writeFile(join(h.path, "a.ts"), "export const a = true\n")
  const revision = await commitAll(h.path, "feat: a")
  await gitOk(h.path, ["switch", "-q", `plan/${SLUG}`])
  // The plan branch moved on before the replay, so the copy is a new commit, not the same one.
  await writeFile(join(h.path, "claim.txt"), "claimed\n")
  await commitAll(h.path, "chore: claim task a")
  await gitOk(h.path, ["cherry-pick", revision])
  const replayed = await revParse(h.path, "HEAD")
  const claim = await revParse(h.path, "HEAD~1")
  await writeFile(
    join(h.path, REL, "tasks/0101-a.md"),
    withFrontmatter(packet("a"), {
      status: "done",
      [MERGED_AS_KEY]: JSON.stringify(recordedLanding(replayed, claim)),
    }),
  )
  await commitAll(h.path, "chore: record landing of a")
  required(h.checkpoint.tasks.a, "h checkpoint tasks a").landingOid = revision
  await saveCheckpoint(h.root, h.checkpoint)
  return { ...h, revision, replayed, claim }
}

test("recovery re-derives a landing a plan-branch rebase replayed as a patch-equivalent commit", async () => {
  const h = await rebasedFixture((replayed) => replayed)
  const report = await recoverFactoryRun(h.root, "4")
  expect(report).toContain(
    `1 rebased task landing re-derived as the patch-equivalent commit on plan/${SLUG}`,
  )
  expect(report).not.toContain("deleted task landing")
  const saved = required(await loadCheckpoint(h.root, SLUG), "saved checkpoint")
  expect(saved.tasks.a?.landingOid).toBe(h.replayed)
  await gitOk(h.path, ["merge-base", "--is-ancestor", h.replayed, "HEAD"])
  await verifyFactoryRunRecovery(h.root, SLUG)
})

test("recovery refuses a rebased landing whose record names a commit that is not the same change", async () => {
  const h = await rebasedFixture((_replayed, claim) => claim)
  const state = await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")
  const head = await revParse(h.path, "HEAD")
  await expect(recoverFactoryRun(h.root, "4")).rejects.toThrow(
    `refused: landing ${h.revision} of task a is not on plan/${SLUG} and no patch-equivalent commit there replaces it: its task record's landing ${h.claim} does not carry the same change`,
  )
  expect(await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")).toBe(state)
  expect(await revParse(h.path, "HEAD")).toBe(head)
})

test.each([
  [
    "a task record that does not carry the saved landing",
    "chore: land task a",
    absentOid("c"),
    "its task record does not carry the saved landing",
  ],
  [
    "an integration branch without the task's landing merge",
    "chore: merge a somehow",
    VANISHED_LANDING,
    "it holds 0 landing merges of the task, not one",
  ],
])(
  "recovery refuses a deleted landing it cannot prove from %s",
  async (_title, subject, saved, reason) => {
    const h = await rewrittenFixture(subject)
    required(h.checkpoint.tasks.a, "h checkpoint tasks a").landingOid = saved
    await saveCheckpoint(h.root, h.checkpoint)
    const state = await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")
    const head = await revParse(h.path, "HEAD")
    await expect(recoverFactoryRun(h.root, "4")).rejects.toThrow(
      `refused: landing ${saved} of task a no longer exists in this repository and plan/${SLUG} gives no replacement: ${reason}`,
    )
    expect(await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")).toBe(state)
    expect(await revParse(h.path, "HEAD")).toBe(head)
  },
)

test("only a repair supersedes an in-run amendment whose approved revision was deleted", async () => {
  const h = await fixture()
  h.checkpoint.planApproved = VANISHED_AMENDMENT
  await saveCheckpoint(h.root, h.checkpoint)
  const state = await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")
  await expect(recoverFactoryRun(h.root, "4")).rejects.toThrow(
    `refused: the approved amendment revision ${VANISHED_AMENDMENT} of ${SLUG} no longer exists`,
  )
  expect(await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")).toBe(state)
  const report = await recoverRepairedRun(h.root, SLUG)
  expect(report).toContain(`the approved amendment revision ${VANISHED_AMENDMENT} no longer exists`)
  const saved = await loadCheckpoint(h.root, SLUG)
  expect(saved?.planApproved).toBeUndefined()
  expect(saved?.base).toBe(h.published)
  await verifyFactoryRunRecovery(h.root, SLUG)
})

test("an in-run amendment is judged against its own parent when the saved base was deleted", async () => {
  const h = await fixture()
  await writeFile(join(h.path, REL, "SCOPE.md"), "# Amended scope\n")
  h.checkpoint.planApproved = await commitAll(h.path, "chore: fixture")
  h.checkpoint.base = VANISHED_BASE
  await saveCheckpoint(h.root, h.checkpoint)
  await writeFile(join(h.root, REL, "SCOPE.md"), "# Unapproved published scope\n")
  await commitAll(h.root, "chore: fixture")
  const state = await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")
  await expect(recoverFactoryRun(h.root, "4")).rejects.toThrow(
    "published plan record changed after the approved amendment",
  )
  expect(await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")).toBe(state)
})
