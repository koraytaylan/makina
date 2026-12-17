import { afterEach, expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { gitOk } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { commitAll } from "../src/gitTree.ts"
import { withJournal } from "../src/journal.ts"
import { committedTaskLandings, repairRunPlanRecord } from "../src/repair.ts"
import { removeFixtures } from "./execution.ts"
import { journalOfType, testJournal } from "./journalFixture.ts"
import {
  done,
  fixture,
  landing,
  PLAN,
  roots,
  TASK,
  TASK_BRANCH,
  TASK_PATH,
} from "./runPlanRepairFixture.ts"

afterEach(async () => {
  await removeFixtures(roots.splice(0))
})

test("missing or invalid landing evidence fails without rewriting records", async () => {
  const { root, checkpoint } = await fixture()
  checkpoint.tasks.a = done()
  await expect(repairRunPlanRecord(root, PLAN, checkpoint)).rejects.toThrow("missing landing OID")
  checkpoint.tasks.a = done("not-a-commit")
  await expect(repairRunPlanRecord(root, PLAN, checkpoint)).rejects.toThrow("merge-base")
  expect(await revParse(root, "HEAD")).toBe(checkpoint.base)
  expect(await gitOk(root, ["status", "--porcelain"])).toBe("")
  await expect(
    repairRunPlanRecord(
      root,
      { slug: "0002-missing", relPath: "docs/plans/0002-missing" },
      checkpoint,
    ),
  ).rejects.toThrow("approved plan record is unavailable")
})

test("matching done metadata still requires the landing commit to be an actual ancestor", async () => {
  const { root, checkpoint } = await fixture()
  const orphan = (
    await gitOk(root, ["commit-tree", "HEAD^{tree}", "-m", "test: unlanded orphan"])
  ).trim()
  const progress = TASK.replace("status: todo", "status: done").replace(
    'merged_as: ""',
    `merged_as: "${orphan}"`,
  )
  await writeFile(join(root, TASK_PATH), progress)
  const head = await commitAll(root, "chore: fixture")
  checkpoint.tasks.a = done(orphan)
  await expect(repairRunPlanRecord(root, PLAN, checkpoint)).rejects.toThrow(
    `landing ${orphan} is not reachable`,
  )
  expect(await revParse(root, "HEAD")).toBe(head)
  expect(await readFile(join(root, TASK_PATH), "utf8")).toBe(progress)
})

const ABBREVIATED_OID_LENGTH = 12

test.each(["orphan", "empty", "symbolic", "abbreviated"] as const)(
  "a committed done record without checkpoint evidence rejects an %s landing OID",
  async (kind) => {
    const { root, checkpoint } = await fixture()
    const orphan = (
      await gitOk(root, ["commit-tree", "HEAD^{tree}", "-m", "test: unlanded orphan"])
    ).trim()
    const mergedAs = {
      orphan,
      empty: "",
      symbolic: "HEAD",
      abbreviated: checkpoint.base.slice(0, ABBREVIATED_OID_LENGTH),
    }[kind]
    const progress = TASK.replace("status: todo", "status: done").replace(
      'merged_as: ""',
      `merged_as: "${mergedAs}"`,
    )
    await writeFile(join(root, TASK_PATH), progress)
    const head = await commitAll(root, "chore: fixture")
    await expect(repairRunPlanRecord(root, PLAN, checkpoint)).rejects.toThrow(
      "committed done record has unverified landing OID",
    )
    expect(await revParse(root, "HEAD")).toBe(head)
    expect(await readFile(join(root, TASK_PATH), "utf8")).toBe(progress)
  },
)

test.each([
  ["numeric", "1234567890"],
  ["mapping", "{ oid: abc }"],
])(
  "a committed done record over an approved %s merged_as names the quoting requirement",
  async (_kind, raw) => {
    const { root, checkpoint } = await fixture()
    const approved = TASK.replace('merged_as: ""', `merged_as: ${raw}`)
    await writeFile(join(root, TASK_PATH), approved)
    checkpoint.base = await commitAll(root, "chore: fixture")
    await writeFile(join(root, TASK_PATH), approved.replace("status: todo", "status: done"))
    const head = await commitAll(root, "chore: fixture")
    await expect(repairRunPlanRecord(root, PLAN, checkpoint)).rejects.toThrow(
      "cannot repair task a: committed done record merged_as must be a quoted string (landing commit OID)",
    )
    expect(await revParse(root, "HEAD")).toBe(head)
  },
)

test("a crash-window done record verifies only against the task branch head", async () => {
  const { root, checkpoint } = await fixture()
  await writeFile(join(root, "a.ts"), "export const a = 1\n")
  const taskHead = await commitAll(root, "chore: fixture")
  await gitOk(root, ["branch", TASK_BRANCH, taskHead])
  checkpoint.tasks.a = landing()
  const claim = (oid: string) =>
    TASK.replace("status: todo", "status: done").replace('merged_as: ""', `merged_as: "${oid}"`)
  // A reachable commit that is not the task branch head proves no landing of this task.
  await writeFile(join(root, TASK_PATH), claim(checkpoint.base))
  const wrong = await commitAll(root, "chore: fixture")
  await expect(repairRunPlanRecord(root, PLAN, checkpoint)).rejects.toThrow(
    `cannot repair task a: committed done record has unverified landing OID ${checkpoint.base}; it must be the head of the task branch ${TASK_BRANCH}`,
  )
  expect(await revParse(root, "HEAD")).toBe(wrong)
  await writeFile(join(root, TASK_PATH), claim(taskHead))
  await commitAll(root, "chore: fixture")
  expect(await repairRunPlanRecord(root, PLAN, checkpoint)).toEqual({ changes: [] })
  expect(await readFile(join(root, TASK_PATH), "utf8")).toBe(claim(taskHead))
  // A saved branch that no longer exists proves no landing; the claim gets the same refusal.
  await gitOk(root, ["branch", "-D", TASK_BRANCH])
  await expect(repairRunPlanRecord(root, PLAN, checkpoint)).rejects.toThrow(
    `cannot repair task a: committed done record has unverified landing OID ${taskHead}; it must be the head of the task branch ${TASK_BRANCH}`,
  )
})

test("adoption skips identical revisions and only lists trees for unchanged packets", async () => {
  const { root, checkpoint } = await fixture()
  const journal = await testJournal()
  const inspect = (head: string) =>
    withJournal(journal, () =>
      committedTaskLandings(
        { worktree: root, planDir: PLAN.relPath, checkpoint, head, judge: "repair" },
        [{ id: "a", file: "0101-a" }],
      ),
    )
  expect(await inspect(checkpoint.base)).toEqual(new Map())
  expect(await journalOfType(journal.directory, "git")).toHaveLength(0)
  await writeFile(join(root, "a.ts"), "export const a = 1")
  const unrelated = await commitAll(root, "chore: unrelated")
  expect(await inspect(unrelated)).toEqual(new Map())
  expect(await journalOfType(journal.directory, "git")).toHaveLength(2)
})
