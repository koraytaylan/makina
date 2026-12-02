import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { gitOk } from "../src/git.ts"
import { commitAll } from "../src/gitTree.ts"
import { contractDriftWarning } from "../src/taskContractDrift.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("contract-drift-")
const PLAN = "docs/plans/0001-plan"
const RECORD = `${PLAN}/AUTHORIZATION.md`

/** A repository whose `task` branch forked from `plan`, with one record on both. */
async function forkedBranch(): Promise<string> {
  const root = await scratch()
  await initTestRepository(root)
  await mkdir(join(root, PLAN), { recursive: true })
  await writeFile(join(root, RECORD), "approved\n")
  await commitAll(root, "base", { withoutHooks: true })
  await gitOk(root, ["branch", "plan"])
  await gitOk(root, ["checkout", "-q", "-b", "task"])
  return root
}

/** Commit `files` on the checked-out branch. */
async function commitFiles(root: string, message: string, files: Record<string, string>) {
  await Promise.all(
    Object.entries(files).map(([path, content]) => writeFile(join(root, path), content)),
  )
  await commitAll(root, message, { withoutHooks: true })
}

test("a branch whose work never touched the authorization record has no drift", async () => {
  const root = await forkedBranch()
  await commitFiles(root, "implement", { "work.ts": "export {}\n" })
  expect(await contractDriftWarning(root, "plan", PLAN)).toBeUndefined()
})

test("a commit that changed the record names itself and what it changed beside it", async () => {
  const root = await forkedBranch()
  await commitFiles(root, "relax the bound", { [RECORD]: "relaxed\n", "proof.ts": "weaker\n" })
  const warning = await contractDriftWarning(root, "plan", PLAN)
  expect(warning).toContain("relax the bound (changed: proof.ts)")
  expect(warning).not.toContain(`changed: ${RECORD}`)
})

test("a later merge restoring the approved record does not hide the commit", async () => {
  const root = await forkedBranch()
  await commitFiles(root, "relax the bound", { [RECORD]: "relaxed\n", "proof.ts": "weaker\n" })
  await gitOk(root, ["checkout", "-q", "plan"])
  await commitFiles(root, "amend", { [RECORD]: "amended\n" })
  await gitOk(root, ["checkout", "-q", "task"])
  await gitOk(root, ["merge", "-q", "-X", "theirs", "--no-edit", "plan"])
  expect(await gitOk(root, ["diff", "plan", "--", RECORD])).toBe("")
  expect(await contractDriftWarning(root, "plan", PLAN)).toContain("relax the bound")
})

test("an amendment merged from the plan branch is approved, not drift", async () => {
  const root = await forkedBranch()
  await gitOk(root, ["checkout", "-q", "plan"])
  await commitFiles(root, "amend", { [RECORD]: "amended\n" })
  await gitOk(root, ["checkout", "-q", "task"])
  await gitOk(root, ["merge", "-q", "--no-edit", "plan"])
  expect(await contractDriftWarning(root, "plan", PLAN)).toBeUndefined()
})

test("a record-only commit the approved record does not carry is still drift", async () => {
  const root = await forkedBranch()
  await commitFiles(root, "declare a touch", { [RECORD]: "declared\n" })
  expect(await contractDriftWarning(root, "plan", PLAN)).toContain(
    "declare a touch (changed: no file outside the plan record)",
  )
})

test("a record-only commit is not drift once the approved record carries its change", async () => {
  const root = await forkedBranch()
  await commitFiles(root, "declare a touch", { [RECORD]: "declared\n" })
  await gitOk(root, ["checkout", "-q", "plan"])
  await commitFiles(root, "publish the touch", { [RECORD]: "declared\n" })
  await gitOk(root, ["checkout", "-q", "task"])
  await gitOk(root, ["merge", "-q", "--no-edit", "plan"])
  expect(await contractDriftWarning(root, "plan", PLAN)).toBeUndefined()
})

test("work committed with a record change stays drift after the approved record carries the change", async () => {
  const root = await forkedBranch()
  await commitFiles(root, "relax the bound", { [RECORD]: "relaxed\n", "proof.ts": "weaker\n" })
  await commitFiles(root, "declare a touch", { [RECORD]: "declared\n" })
  await gitOk(root, ["checkout", "-q", "plan"])
  await commitFiles(root, "publish the touch", { [RECORD]: "declared\n" })
  await gitOk(root, ["checkout", "-q", "task"])
  await gitOk(root, ["merge", "-q", "--no-edit", "plan"])
  const warning = await contractDriftWarning(root, "plan", PLAN)
  expect(warning).toContain("relax the bound (changed: proof.ts)")
  expect(warning).not.toContain("declare a touch")
})
