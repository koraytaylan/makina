/** Approval against a person's base checkout: its uncommitted changes are theirs, except plan records. */
import { expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { gitOk } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { approvePlanningBranch } from "../src/planningApproval.ts"
import { createPlanningBranch } from "../src/planningBranch.ts"
import { listPlanningRecords } from "../src/planningRecords.ts"
import { PLAN_RECORDS_ROOT } from "../src/planPaths.ts"
import { repositoryState } from "./deliveryFixtures.ts"
import { reviewedBatch } from "./planFixture.ts"
import {
  fixture,
  mathCore,
  registerPlanningBranchFixtures,
  TEST_TIMEOUT_MS,
} from "./planningBranchFixture.ts"

registerPlanningBranchFixtures()

/** A reviewed batch of one plan on a fresh repository: its root and the batch. */
async function reviewed() {
  const root = await fixture()
  const record = await reviewedBatch(
    await createPlanningBranch(root, "math-tools", "main", [mathCore]),
  )
  return { root, record }
}

/** Write `content` as `path` under `root`, making its directory. */
async function write(root: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true })
  await writeFile(join(root, path), content)
}

/** Whether the saved record of `branch` is approved. */
async function approved(root: string, branch: string): Promise<boolean> {
  const record = (await listPlanningRecords(root)).find((candidate) => candidate.branch === branch)
  return record?.approvedOid !== undefined
}

test(
  "an approval lands past unrelated unstaged, staged and untracked changes and leaves them as they were",
  async () => {
    const { root, record } = await reviewed()
    await write(root, "README.md", "# Mine, unstaged\n")
    await write(root, "staged.txt", "staged\n")
    await gitOk(root, ["add", "staged.txt"])
    await write(root, "notes/untracked.txt", "untracked\n")
    const status = ["status", "--porcelain=v1", "--untracked-files=all"]
    const held = await gitOk(root, status)
    expect(held).toBe(" M README.md\nA  staged.txt\n?? notes/untracked.txt\n")
    const report = await approvePlanningBranch(root, record.branch)
    expect(report).toContain(`Approved ${record.branch}`)
    expect(await approved(root, record.branch)).toBe(true)
    expect(await gitOk(root, status)).toBe(held)
    expect(await readFile(join(root, "README.md"), "utf8")).toBe("# Mine, unstaged\n")
    expect(await gitOk(root, ["diff", "--cached", "--name-only"])).toBe("staged.txt\n")
    expect(
      await gitOk(root, ["ls-tree", "-r", "--name-only", "HEAD", PLAN_RECORDS_ROOT]),
    ).toContain("PLAN.md")
  },
  TEST_TIMEOUT_MS,
)

/** Each way the plan records of the base checkout hold an uncommitted change. */
const RECORD_CHANGES: ReadonlyArray<{
  readonly title: string
  readonly path: string
  readonly stage: boolean
}> = [
  {
    title: "an untracked plan record",
    path: `${PLAN_RECORDS_ROOT}/0009-mine/PLAN.md`,
    stage: false,
  },
  { title: "a staged plan record", path: `${PLAN_RECORDS_ROOT}/0009-mine/PLAN.md`, stage: true },
  {
    title: "an untracked file at a path the plan adds",
    path: `${PLAN_RECORDS_ROOT}/0001-math-core/PLAN.md`,
    stage: false,
  },
]

for (const { title, path, stage } of RECORD_CHANGES) {
  test(
    `${title} refuses the approval, names it and lands nothing`,
    async () => {
      const { root, record } = await reviewed()
      await write(root, path, "mine\n")
      if (stage) {
        await gitOk(root, ["add", path])
      }
      const before = await repositoryState(root)
      await expect(approvePlanningBranch(root, record.branch)).rejects.toThrow(
        `the plan records under ${PLAN_RECORDS_ROOT} have uncommitted changes in ${root} (${path}); commit or discard them, then run the command again`,
      )
      expect(await repositoryState(root)).toBe(before)
      expect(await approved(root, record.branch)).toBe(false)
    },
    TEST_TIMEOUT_MS,
  )
}

test(
  "a base checkout on another branch refuses the approval and keeps its changes",
  async () => {
    const { root, record } = await reviewed()
    await gitOk(root, ["switch", "-q", "-c", "elsewhere"])
    await write(root, "README.md", "# Mine\n")
    const before = await repositoryState(root)
    await expect(approvePlanningBranch(root, record.branch)).rejects.toThrow(
      `approval requires the configured base branch main checked out in ${root}`,
    )
    expect(await repositoryState(root)).toBe(before)
    expect(await approved(root, record.branch)).toBe(false)
  },
  TEST_TIMEOUT_MS,
)

test(
  "a change the person makes to a plan record while the approval runs refuses the move, lands nothing and leaves the record unapproved",
  async () => {
    const { root, record } = await reviewed()
    const path = `${PLAN_RECORDS_ROOT}/0001-math-core/PLAN.md`
    const base = await revParse(root, "HEAD")
    const progress = (message: string) => {
      if (message.startsWith("Landing ")) {
        writeFileSync(join(root, path), "mine\n")
      }
    }
    await mkdir(join(root, dirname(path)), { recursive: true })
    await expect(approvePlanningBranch(root, record.branch, { progress })).rejects.toThrow(
      `approval of ${record.branch} did not land: the base checkout ${root} has uncommitted changes in 1 file`,
    )
    expect(await revParse(root, "HEAD")).toBe(base)
    expect(await readFile(join(root, path), "utf8")).toBe("mine\n")
    expect(await gitOk(root, ["diff", "--cached", "--name-only"])).toBe("")
    expect(await approved(root, record.branch)).toBe(false)
  },
  TEST_TIMEOUT_MS,
)
