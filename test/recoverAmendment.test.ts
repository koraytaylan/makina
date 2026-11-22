/** Recovery around an approved in-run amendment and a deleted plan record directory. */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint, saveCheckpoint, slugDir } from "../src/checkpoint.ts"
import { gitOk, shortOid } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { commitAll } from "../src/gitTree.ts"
import { loadPlan } from "../src/plan.ts"
import { recoverFactoryRun, recoverRepairedRun } from "../src/recover.ts"
import { verifyFactoryRunRecovery } from "../src/recoverVerify.ts"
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

test("recovery honours an approved amendment made after tasks landed", async () => {
  const h = await completedFixture()
  await writeFile(join(h.path, REL, "SCOPE.md"), "# Amended scope\n")
  const amendment = await commitAll(h.path, "chore: fixture")
  h.checkpoint.planApproved = amendment
  await saveCheckpoint(h.root, h.checkpoint)
  await writeFile(join(h.root, "base.ts"), "advance the base\n")
  const published = await commitAll(h.root, "chore: fixture")
  expect(await recoverFactoryRun(h.root, "4")).toContain(`Recovered ${SLUG} at ${published}`)
  expect(await readFile(join(h.path, REL, "SCOPE.md"), "utf8")).toBe("# Amended scope\n")
  expect(await readFile(join(h.path, "base.ts"), "utf8")).toBe("advance the base\n")
  const records = await loadPlan(join(h.path, REL))
  expect(records.tasks.map((task) => `${task.status} ${task.mergedAs}`)).toEqual([
    `done ${required(h.checkpoint.tasks.a, "h checkpoint tasks a").landingOid}`,
    `done ${required(h.checkpoint.tasks.b, "h checkpoint tasks b").landingOid}`,
  ])
  await gitOk(h.path, ["merge-base", "--is-ancestor", amendment, "HEAD"])
  await verifyFactoryRunRecovery(h.root, SLUG)
})

/** Two in-run amendments on the saved run's plan branch, the later one recorded as approved. */
async function twiceAmended() {
  const h = await completedFixture()
  await writeFile(join(h.path, REL, "SCOPE.md"), "# Amended scope\n")
  await commitAll(h.path, "chore: fixture")
  await writeFile(join(h.path, REL, "NOTES.md"), "# A second amendment\n")
  const amendment = await commitAll(h.path, "chore: fixture")
  h.checkpoint.planApproved = amendment
  await saveCheckpoint(h.root, h.checkpoint)
  return { h, amendment }
}

test("recovery honours a second in-run amendment when the published record never changed", async () => {
  const { h, amendment } = await twiceAmended()
  await writeFile(join(h.root, "base.ts"), "advance the base\n")
  const published = await commitAll(h.root, "chore: fixture")
  expect(await recoverFactoryRun(h.root, "4")).toContain(`Recovered ${SLUG} at ${published}`)
  expect(await readFile(join(h.path, REL, "SCOPE.md"), "utf8")).toBe("# Amended scope\n")
  expect(await readFile(join(h.path, REL, "NOTES.md"), "utf8")).toBe("# A second amendment\n")
  expect((await loadCheckpoint(h.root, SLUG))?.planApproved).toBe(amendment)
  await verifyFactoryRunRecovery(h.root, SLUG)
})

test("a repair that left the published record alone keeps a run's two in-run amendments", async () => {
  const { h, amendment } = await twiceAmended()
  await writeFile(join(h.root, "base.ts"), "a repair outside the plan record\n")
  const repaired = await commitAll(h.root, "chore: fixture")
  expect(await recoverRepairedRun(h.root, SLUG)).toContain(`Recovered ${SLUG} at ${repaired}`)
  expect((await loadCheckpoint(h.root, SLUG))?.planApproved).toBe(amendment)
  expect(await readFile(join(h.path, REL, "SCOPE.md"), "utf8")).toBe("# Amended scope\n")
})

test("a published record that drifted under two in-run amendments is still refused", async () => {
  const { h } = await twiceAmended()
  await writeFile(join(h.root, REL, "SCOPE.md"), "# Unapproved published scope\n")
  await commitAll(h.root, "chore: fixture")
  await expect(recoverFactoryRun(h.root, "4")).rejects.toThrow(
    "published plan record changed after the approved amendment",
  )
})

test("recovery refuses a published plan record that drifted after the approved amendment", async () => {
  const h = await completedFixture()
  await writeFile(join(h.path, REL, "SCOPE.md"), "# Amended scope\n")
  const amendment = await commitAll(h.path, "chore: fixture")
  h.checkpoint.planApproved = amendment
  await saveCheckpoint(h.root, h.checkpoint)
  await writeFile(join(h.root, REL, "SCOPE.md"), "# Unapproved published scope\n")
  await commitAll(h.root, "chore: fixture")
  const state = await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")
  await expect(recoverFactoryRun(h.root, "4")).rejects.toThrow(
    "published plan record changed after the approved amendment",
  )
  expect(await revParse(h.path, "HEAD")).toBe(amendment)
  expect(await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")).toBe(state)
})

test("a repair's recovery lets its changed published plan record supersede the in-run amendment", async () => {
  const h = await completedFixture()
  await writeFile(join(h.path, REL, "SCOPE.md"), "# Amended scope\n")
  const amendment = await commitAll(h.path, "chore: fixture")
  h.checkpoint.planApproved = amendment
  await saveCheckpoint(h.root, h.checkpoint)
  await writeFile(join(h.root, REL, "SCOPE.md"), "# Repaired published scope\n")
  const repaired = await commitAll(h.root, "chore: fixture")
  const report = await recoverRepairedRun(h.root, SLUG)
  expect(report).toContain(`Recovered ${SLUG} at ${repaired}`)
  expect(report).toContain(
    "the repaired published plan record superseded the run's in-run amendment",
  )
  const saved = await loadCheckpoint(h.root, SLUG)
  expect(saved?.planApproved).toBeUndefined()
  expect(saved?.base).toBe(repaired)
  expect(await readFile(join(h.path, REL, "SCOPE.md"), "utf8")).toBe("# Repaired published scope\n")
  await verifyFactoryRunRecovery(h.root, SLUG)
})

test("a repair's recovery carries an amended record file the repair left unchanged into the published record", async () => {
  const h = await completedFixture()
  await writeFile(join(h.path, REL, "SCOPE.md"), "# Amended scope\n")
  h.checkpoint.planApproved = await commitAll(h.path, "chore: fixture")
  await saveCheckpoint(h.root, h.checkpoint)
  await writeFile(join(h.root, REL, "NOTES.md"), "# Repair notes\n")
  await writeFile(join(h.root, "unrelated.ts"), "an edit the person has not committed\n")
  await gitOk(h.root, ["add", "--", join(REL, "NOTES.md")])
  await gitOk(h.root, ["commit", "-q", "-m", "chore: fixture"])
  const report = await recoverRepairedRun(h.root, SLUG)
  expect(report).toContain(
    `the host carried the run's in-run amendment of ${REL}/SCOPE.md into the published record`,
  )
  expect(await gitOk(h.root, ["show", `HEAD:${REL}/SCOPE.md`])).toBe("# Amended scope\n")
  expect(await gitOk(h.root, ["log", "-1", "--format=%s"])).toContain(
    "docs(plan): carry the in-run amendment of SCOPE.md into the published record",
  )
  expect((await gitOk(h.root, ["status", "--porcelain"])).trim()).toBe("?? unrelated.ts")
  const saved = await loadCheckpoint(h.root, SLUG)
  expect(saved?.planApproved).toBeUndefined()
  expect(saved?.base).toBe(await revParse(h.root, "HEAD"))
  expect(await readFile(join(h.path, REL, "SCOPE.md"), "utf8")).toBe("# Amended scope\n")
  expect(await readFile(join(h.path, REL, "NOTES.md"), "utf8")).toBe("# Repair notes\n")
  await rm(join(h.root, "unrelated.ts"))
  await verifyFactoryRunRecovery(h.root, SLUG)
})

test("a repair's recovery appends the amendment's authorization entry a repair's own record lacks", async () => {
  const h = await completedFixture()
  const record = join(REL, "AUTHORIZATION.md")
  const first = "# Authorization record\n\n## Amendment: first\n\nBasis one.\n"
  await writeFile(join(h.root, record), first)
  h.checkpoint.base = await commitAll(h.root, "chore: fixture")
  await gitOk(h.path, ["merge", "-q", "--no-edit", h.checkpoint.base])
  const second =
    "## Amendment: second\n\nBasis two.\n\n### Correction: second restated\n\nBasis three."
  await writeFile(join(h.path, record), `${first}\n${second}\n`)
  await writeFile(join(h.path, REL, "SCOPE.md"), "# Amended scope\n")
  h.checkpoint.planApproved = await commitAll(h.path, "chore: fixture")
  await saveCheckpoint(h.root, h.checkpoint)
  const repair = "## Correction: the repair's own entry\n\nBasis four."
  await writeFile(join(h.root, record), `${first}\n${repair}\n`)
  await commitAll(h.root, "chore: fixture")
  const report = await recoverRepairedRun(h.root, SLUG)
  expect(report).toContain(
    `the host carried the run's in-run amendment of ${REL}/SCOPE.md, ${record} into the published record`,
  )
  const published = `${first}\n${repair}\n\n${second}\n`
  expect(await gitOk(h.root, ["show", `HEAD:${record}`])).toBe(published)
  expect(await readFile(join(h.path, record), "utf8")).toBe(published)
  expect(await readFile(join(h.path, REL, "SCOPE.md"), "utf8")).toBe("# Amended scope\n")
  // A second recovery finds every entry carried and commits nothing more.
  const head = await revParse(h.root, "HEAD")
  await recoverRepairedRun(h.root, SLUG)
  expect(await revParse(h.root, "HEAD")).toBe(head)
  await verifyFactoryRunRecovery(h.root, SLUG)
})

test("a repair's recovery refuses to revert a record file the amendment deleted and the repair left", async () => {
  const h = await completedFixture()
  await writeFile(join(h.root, REL, "SCOPE.md"), "# Published scope\n")
  h.checkpoint.base = await commitAll(h.root, "chore: fixture")
  await gitOk(h.path, ["merge", "-q", "--no-edit", h.checkpoint.base])
  await gitOk(h.path, ["rm", "-q", join(REL, "SCOPE.md")])
  const amendment = await commitAll(h.path, "chore: fixture")
  h.checkpoint.planApproved = amendment
  await saveCheckpoint(h.root, h.checkpoint)
  await writeFile(join(h.root, REL, "NOTES.md"), "# Repair notes\n")
  const repaired = await commitAll(h.root, "chore: fixture")
  const state = await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")
  await expect(recoverRepairedRun(h.root, SLUG)).rejects.toThrow(
    `refused: the repaired published plan record would revert the run's in-run amendment ${shortOid(amendment)} of ${REL}/SCOPE.md`,
  )
  expect(await revParse(h.root, "HEAD")).toBe(repaired)
  expect(await revParse(h.path, "HEAD")).toBe(amendment)
  expect(JSON.parse(await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8"))).toEqual(
    JSON.parse(state),
  )
})

test("a repair that carries the amended file into the published record supersedes the amendment", async () => {
  const h = await completedFixture()
  await writeFile(join(h.path, REL, "SCOPE.md"), "# Amended scope\n")
  const amendment = await commitAll(h.path, "chore: fixture")
  h.checkpoint.planApproved = amendment
  await saveCheckpoint(h.root, h.checkpoint)
  await writeFile(join(h.root, REL, "SCOPE.md"), "# Amended scope\n")
  await writeFile(join(h.root, REL, "NOTES.md"), "# Repair notes\n")
  const repaired = await commitAll(h.root, "chore: fixture")
  expect(await recoverRepairedRun(h.root, SLUG)).toContain(`Recovered ${SLUG} at ${repaired}`)
  expect((await loadCheckpoint(h.root, SLUG))?.planApproved).toBeUndefined()
  expect(await readFile(join(h.path, REL, "SCOPE.md"), "utf8")).toBe("# Amended scope\n")
  expect(await readFile(join(h.path, REL, "NOTES.md"), "utf8")).toBe("# Repair notes\n")
})

test("a repair's recovery skips a plan without a recoverable saved run", async () => {
  const h = await fixture()
  h.checkpoint.phase = "landed"
  await saveCheckpoint(h.root, h.checkpoint)
  const state = await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")
  expect(await recoverRepairedRun(h.root, SLUG)).toBeUndefined()
  expect(await readFile(join(slugDir(h.root, SLUG), "state.json"), "utf8")).toBe(state)
})

test("recovery restores a plan record directory deleted in a preserved checkout", async () => {
  const h = await fixture()
  await gitOk(h.path, ["rm", "-rq", "--", REL])
  await gitOk(h.path, ["commit", "-qm", "chore: delete records"])
  expect(await recoverFactoryRun(h.root, "4")).toContain("Recovered")
  const records = await loadPlan(join(h.path, REL))
  expect(records.tasks.find((task) => task.id === "a")).toMatchObject({
    status: "done",
    mergedAs: required(h.checkpoint.tasks.a, "h checkpoint tasks a").landingOid,
  })
  expect(await readFile(join(h.path, REL, "SCOPE.md"), "utf8")).toBe("# Approved scope\n")
  expect(await readFile(join(h.path, REL, "STATUS.md"), "utf8")).toBe("# Status\n")
  expect(await gitOk(h.path, ["status", "--porcelain"])).toBe("")
  await verifyFactoryRunRecovery(h.root, SLUG)
})
