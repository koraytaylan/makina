/** Discarding a planning branch a caller made: the branch goes only while it points at the commit the caller made. */
import { expect, test } from "bun:test"
import { rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { lstatIfPresent } from "../src/fsPath.ts"
import { gitOk } from "../src/git.ts"
import { branchExists, revParse } from "../src/gitRepository.ts"
import { listWorktrees } from "../src/gitWorktree.ts"
import { createPlanningBranch, discardPlanningBranch } from "../src/planningBranch.ts"
import { PLANNING_RECORD_EXTENSION } from "../src/planningRecordRead.ts"
import {
  fixture,
  mathCore,
  registerPlanningBranchFixtures,
  TEST_TIMEOUT_MS,
} from "./planningBranchFixture.ts"

registerPlanningBranchFixtures()

const MADE = { attached: true, saved: true }

/** A planning branch with one commit of its own beyond the base. */
async function committedBranch() {
  const root = await fixture()
  const record = await createPlanningBranch(root, "math-tools", "main", [mathCore])
  await writeFile(join(record.directory, "note.txt"), "a commit of the caller\n")
  await gitOk(record.directory, ["add", "note.txt"])
  await gitOk(record.directory, ["commit", "-qm", "docs: note"])
  return { root, record, head: await revParse(record.directory, "HEAD") }
}

test(
  "a branch still at the commit the caller made is removed with its checkout and its record",
  async () => {
    const { root, record, head } = await committedBranch()
    const failure = new Error("the reading failed")
    await expect(
      discardPlanningBranch(failure, root, record, { made: MADE, expectedOid: head }),
    ).rejects.toBe(failure)
    expect(await branchExists(root, record.branch)).toBe(false)
    expect(await lstatIfPresent(record.directory)).toBeUndefined()
    expect(await lstatIfPresent(`${record.directory}${PLANNING_RECORD_EXTENSION}`)).toBeUndefined()
  },
  TEST_TIMEOUT_MS,
)

test(
  "a branch that moved past the expected commit is kept, and the failure names both causes",
  async () => {
    const { root, record, head } = await committedBranch()
    await writeFile(join(record.directory, "later.txt"), "someone else's commit\n")
    await gitOk(record.directory, ["add", "later.txt"])
    await gitOk(record.directory, ["commit", "-qm", "docs: later"])
    const failure = new Error("the reading failed")
    const thrown = await discardPlanningBranch(failure, root, record, {
      made: MADE,
      expectedOid: head,
    }).catch((error: unknown) => error)
    expect(thrown).toBeInstanceOf(AggregateError)
    expect((thrown as AggregateError).errors[0]).toBe(failure)
    expect(await branchExists(root, record.branch)).toBe(true)
  },
  TEST_TIMEOUT_MS,
)

test(
  "a branch nothing was committed on is removed against the planning baseline",
  async () => {
    const root = await fixture()
    const record = await createPlanningBranch(root, "math-tools", "main", [mathCore])
    const failure = new Error("stopped")
    await expect(
      discardPlanningBranch(failure, root, record, { made: MADE, expectedOid: record.baseOid }),
    ).rejects.toBe(failure)
    expect(await branchExists(root, record.branch)).toBe(false)
  },
  TEST_TIMEOUT_MS,
)

test(
  "discarding a missing planning checkout leaves an unrelated missing checkout registered",
  async () => {
    const { root, record, head } = await committedBranch()
    const personal = join(root, "personal")
    await gitOk(root, ["worktree", "add", "-q", "--detach", personal])
    await rm(personal, { recursive: true })
    await rm(record.directory, { recursive: true })

    const failure = new Error("the reading failed")
    await expect(
      discardPlanningBranch(failure, root, record, { made: MADE, expectedOid: head }),
    ).rejects.toBe(failure)
    const listing = await listWorktrees(root)
    expect(listing).toContain(personal)
    expect(listing).not.toContain(record.directory)
    expect(await branchExists(root, record.branch)).toBe(false)
  },
  TEST_TIMEOUT_MS,
)
