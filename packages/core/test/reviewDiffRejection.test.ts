import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { git, gitOk } from "../src/git.ts"
import { diffOmittingLockfiles } from "../src/gitMerge.ts"
import { commitAll } from "../src/gitTree.ts"
import { changesSinceRejection, reviewBaseline } from "../src/reviewDiff.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"

const PLAN_PATH = "docs/plans/0001-review"
const scratch = scratchDirectories("makina-review-rejection-")

async function write(root: string, path: string, text: string): Promise<void> {
  await writeFile(join(root, path), text)
}

async function rejectedThenMergedFixture(conflictingSibling: boolean) {
  const root = await scratch()
  await initTestRepository(root)
  await mkdir(join(root, PLAN_PATH), { recursive: true })
  await write(root, `${PLAN_PATH}/STATUS.md`, "initial record\n")
  await write(root, "task.ts", "original task\n")
  await commitAll(root, "test: initial baseline")
  await gitOk(root, ["branch", "plan"])
  await gitOk(root, ["checkout", "-qb", "task"])
  await write(root, "task.ts", "rejected task\n")
  const rejectedHead = await commitAll(root, "test: rejected review snapshot")
  await gitOk(root, ["checkout", "-q", "plan"])
  await write(root, "sibling.ts", "landed sibling task\n")
  await write(root, `${PLAN_PATH}/STATUS.md`, "amended record\n")
  if (conflictingSibling) {
    await write(root, "task.ts", "sibling rewrite\n")
  }
  await commitAll(root, "test: a sibling lands and the plan is amended")
  await gitOk(root, ["checkout", "-q", "task"])
  const merged = await git(root, ["merge", "--no-ff", "--no-edit", "plan"])
  if (merged.code !== 0) {
    await write(root, "task.ts", "resolved task\n")
    await commitAll(root, "test: adopt the amended plan")
  }
  await write(root, "task.ts", "corrected task\n")
  await commitAll(root, "test: corrected review snapshot")
  const review = await reviewBaseline(root, { planBranch: "plan", planPath: PLAN_PATH })
  return { root, rejectedHead, review }
}

test("the changes since a rejected snapshot exclude work a later plan-branch merge carried in", async () => {
  const { root, rejectedHead, review } = await rejectedThenMergedFixture(false)
  const changes = await changesSinceRejection(root, {
    base: review.base,
    rejectedHead,
    head: review.head,
    planPath: PLAN_PATH,
  })
  expect(changes).toContain("-rejected task")
  expect(changes).toContain("+corrected task")
  expect(changes).not.toContain("sibling.ts")
  expect(changes).not.toContain("STATUS.md")
  const plainRange = await diffOmittingLockfiles(root, rejectedHead, review.head, {
    omittedPaths: [PLAN_PATH],
  })
  expect(plainRange).toContain("sibling.ts")
})

test("the changes since a rejected snapshot are undefined when merged-in work conflicts with it", async () => {
  const { root, rejectedHead, review } = await rejectedThenMergedFixture(true)
  expect(
    await changesSinceRejection(root, {
      base: review.base,
      rejectedHead,
      head: review.head,
      planPath: PLAN_PATH,
    }),
  ).toBeUndefined()
})
