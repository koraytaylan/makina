import { afterEach, expect, test } from "bun:test"
import { chmod, lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { gitOk } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { commitAll } from "../src/gitTree.ts"
import { inspectRunPlanRecord, repairRunPlanRecord } from "../src/repair.ts"
import { EXECUTABLE_MODE, removeFixtures, sh } from "./execution.ts"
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
import { within } from "./timing.ts"

afterEach(async () => {
  await removeFixtures(roots.splice(0))
})

test("healthy records need no repair or commit", async () => {
  const { root, checkpoint } = await fixture()
  expect(await repairRunPlanRecord(root, PLAN, checkpoint)).toEqual({ changes: [] })
  expect(await revParse(root, "HEAD")).toBe(checkpoint.base)
})

test("startup and repairs preserve literal names, binary bytes and executable fixture modes", async () => {
  const { root, checkpoint } = await fixture()
  const path = `${PLAN.relPath}/NULL-CONFIG-ORIGIN\tWITH\nCONTROLS.gitconfig`
  const binary = `${PLAN.relPath}/binary fixture `
  const bytes = Buffer.from("00ff80fe0a", "hex")
  await writeFile(join(root, path), "approved fixture\n")
  await writeFile(join(root, binary), bytes)
  await chmod(join(root, binary), EXECUTABLE_MODE)
  await gitOk(root, ["add", "--", PLAN.relPath])
  await gitOk(root, ["update-index", "--chmod=+x", binary])
  await gitOk(root, ["commit", "-qm", "test: literal and binary fixtures"])
  checkpoint.base = await revParse(root, "HEAD")
  expect(await inspectRunPlanRecord(root, PLAN, checkpoint)).toEqual({ changes: [], documents: [] })
  expect(await repairRunPlanRecord(root, PLAN, checkpoint)).toEqual({ changes: [] })
  await writeFile(join(root, path), "corrupt fixture\n")
  await writeFile(join(root, binary), "corrupt binary\n")
  await writeFile(join(root, PLAN.relPath, "ARCHITECTURE.md"), "corrupt architecture\n")
  await commitAll(root, "chore: fixture")
  expect((await repairRunPlanRecord(root, PLAN, checkpoint)).commit).toBeDefined()
  expect(await readFile(join(root, path), "utf8")).toBe("approved fixture\n")
  expect(await readFile(join(root, binary))).toEqual(bytes)
  expect(await gitOk(root, ["ls-tree", "HEAD", "--", binary])).toStartWith("100755 blob ")
  expect(await gitOk(root, ["status", "--porcelain"])).toBe("")
})

test("repairs committed requirements while preserving host progress and run notes", async () => {
  const { root, checkpoint } = await fixture()
  await writeFile(join(root, "implementation.ts"), "export const implemented = true\n")
  const landingOid = await commitAll(root, "chore: fixture")
  checkpoint.tasks.a = done(landingOid)
  await writeFile(
    join(root, TASK_PATH),
    TASK.replace("id: a", "id: rewritten").replace("real proof", "nothing"),
  )
  await writeFile(join(root, PLAN.relPath, "PLAN.md"), "# Rewritten plan\n")
  await writeFile(
    join(root, PLAN.relPath, "STATUS.md"),
    "---\nstatus: failed\n---\n# Rewritten status\n\n## Factory runs\n\n- previous run\n",
  )
  await commitAll(root, "chore: fixture")
  const report = await repairRunPlanRecord(root, PLAN, checkpoint)
  expect(report.commit).toBe(await revParse(root, "HEAD"))
  const repaired = await readFile(join(root, TASK_PATH), "utf8")
  expect(repaired).toContain("id: a")
  expect(repaired).toContain("status: done")
  expect(repaired).toContain(`merged_as: "${landingOid}"`)
  expect(repaired).toContain("real proof")
  expect(await readFile(join(root, PLAN.relPath, "PLAN.md"), "utf8")).toBe("# Approved plan\n")
  const status = await readFile(join(root, PLAN.relPath, "STATUS.md"), "utf8")
  expect(status).toContain("status: failed")
  expect(status).toContain("# Status")
  expect(status).toContain("## Factory runs\n\n- previous run")
  expect(await repairRunPlanRecord(root, PLAN, checkpoint)).toEqual({ changes: [] })
})

test("removes a forged record hidden by a self-ignoring plan .gitignore", async () => {
  const { root, checkpoint } = await fixture()
  const forged = join(root, PLAN.relPath, "AUTHORIZATION.md")
  await writeFile(join(root, PLAN.relPath, ".gitignore"), "*\n")
  await writeFile(forged, "forged amendment\n")
  expect(await gitOk(root, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
  expect((await inspectRunPlanRecord(root, PLAN, checkpoint)).changes).toEqual([
    "uncommitted plan-record edits",
  ])
  expect(await repairRunPlanRecord(root, PLAN, checkpoint)).toEqual({
    changes: ["uncommitted plan-record edits"],
  })
  expect(await readFile(forged, "utf8").catch(() => undefined)).toBeUndefined()
  expect(await gitOk(root, ["status", "--porcelain", "--ignored=matching"])).toBe("")
  expect(await revParse(root, "HEAD")).toBe(checkpoint.base)
})

test("recovers a deleted record and removes extra packets without committing unrelated changes", async () => {
  const { root, checkpoint } = await fixture()
  checkpoint.tasks.a = done(checkpoint.base)
  await rm(join(root, PLAN.relPath), { recursive: true })
  await commitAll(root, "chore: fixture")
  await mkdir(join(root, PLAN.relPath, "tasks"), { recursive: true })
  await writeFile(join(root, PLAN.relPath, "tasks/0102-rogue.md"), "extra packet\n")
  await writeFile(join(root, "implementation.ts"), "keep implementation edits\n")
  await mkdir(join(root, "docs/plans/0002-other"), { recursive: true })
  await writeFile(join(root, "docs/plans/0002-other/PLAN.md"), "keep other plan\n")
  await gitOk(root, ["add", "implementation.ts", "docs/plans/0002-other/PLAN.md"])
  const report = await repairRunPlanRecord(root, PLAN, checkpoint)
  expect(report.commit).toBeDefined()
  expect(await readFile(join(root, TASK_PATH), "utf8")).toContain("status: done")
  expect(await Bun.file(join(root, PLAN.relPath, "tasks/0102-rogue.md")).exists()).toBe(false)
  expect(await gitOk(root, ["diff", "--cached", "--name-only"])).toBe(
    "docs/plans/0002-other/PLAN.md\nimplementation.ts\n",
  )
  expect(await gitOk(root, ["show", "--format=", "--name-only", "HEAD"])).not.toContain(
    "implementation.ts",
  )
  expect(await readFile(join(root, "implementation.ts"), "utf8")).toBe(
    "keep implementation edits\n",
  )
})

test("uncommitted drift is repaired without an empty commit or accepting forged progress", async () => {
  const { root, checkpoint } = await fixture()
  await writeFile(
    join(root, TASK_PATH),
    TASK.replace("status: todo", "status: done").replace("real proof", "nothing"),
  )
  await writeFile(join(root, PLAN.relPath, "rogue.md"), "extra\n")
  const report = await repairRunPlanRecord(root, PLAN, checkpoint)
  expect(report.changes).toContain("uncommitted plan-record edits")
  expect(report.commit).toBeUndefined()
  expect(await revParse(root, "HEAD")).toBe(checkpoint.base)
  expect(await readFile(join(root, TASK_PATH), "utf8")).toBe(TASK)
  expect(await gitOk(root, ["status", "--porcelain"])).toBe("")
})

test("committed extra packets are removed by the scoped repair commit", async () => {
  const { root, checkpoint } = await fixture()
  const extra = `${PLAN.relPath}/tasks/0102-extra.md`
  await writeFile(join(root, extra), "extra\n")
  await commitAll(root, "chore: fixture")
  const report = await repairRunPlanRecord(root, PLAN, checkpoint)
  expect(report.changes).toContain(`${extra}: added to the plan record`)
  expect(report.changes).not.toContain(extra)
  expect(await Bun.file(join(root, extra)).exists()).toBe(false)
  expect(report.commit).toBeDefined()
})

test("uncommitted drift preserves committed progress without leaving baseline status staged", async () => {
  const { root, checkpoint } = await fixture()
  await gitOk(root, ["branch", TASK_BRANCH, checkpoint.base])
  checkpoint.tasks.a = landing()
  const progress = TASK.replace("status: todo", "status: done").replace(
    'merged_as: ""',
    `merged_as: "${checkpoint.base}"`,
  )
  await writeFile(join(root, TASK_PATH), progress)
  const head = await commitAll(root, "chore: fixture")
  await writeFile(join(root, TASK_PATH), `${progress}\nUncommitted drift.\n`)
  const repair = await repairRunPlanRecord(root, PLAN, checkpoint)
  expect(repair.commit).toBeUndefined()
  expect(await revParse(root, "HEAD")).toBe(head)
  expect(await readFile(join(root, TASK_PATH), "utf8")).toBe(progress)
  expect(await gitOk(root, ["status", "--porcelain"])).toBe("")
})

test("malformed committed metadata is repaired from approved fields and checkpoint evidence", async () => {
  const { root, checkpoint } = await fixture()
  checkpoint.tasks.a = done(checkpoint.base)
  await writeFile(join(root, TASK_PATH), "---\nid: [broken\nstatus: invalid\n---\nChanged body.\n")
  await commitAll(root, "chore: fixture")
  const repair = await repairRunPlanRecord(root, PLAN, checkpoint)
  expect(repair.commit).toBeDefined()
  expect(await readFile(join(root, TASK_PATH), "utf8")).toContain("status: done")
  expect(await readFile(join(root, TASK_PATH), "utf8")).toContain("real proof")
})

test("record repair preserves the latest owner-authorized plan revision", async () => {
  const { root, checkpoint } = await fixture()
  const authorization = `${PLAN.relPath}/AUTHORIZATION.md`
  await writeFile(join(root, TASK_PATH), TASK.replace("real proof", "amended proof"))
  await writeFile(join(root, authorization), "# Owner authorization\n\nAmended bound.\n")
  checkpoint.planApproved = await commitAll(root, "chore: fixture")
  expect(checkpoint.planApproved).not.toBe(checkpoint.base)
  expect(await gitOk(root, ["show", `${checkpoint.base}:${TASK_PATH}`])).toContain("real proof")

  await writeFile(join(root, TASK_PATH), TASK.replace("real proof", "corrupt proof"))
  await commitAll(root, "chore: fixture")
  const repair = await repairRunPlanRecord(root, PLAN, checkpoint)
  expect(repair.commit).toBeDefined()
  expect(await readFile(join(root, TASK_PATH), "utf8")).toContain("amended proof")
  expect(await readFile(join(root, authorization), "utf8")).toContain("Amended bound.")
  expect(await repairRunPlanRecord(root, PLAN, checkpoint)).toEqual({ changes: [] })
})

test("a done task only recovers its own packet, never a hyphenated id sharing its suffix", async () => {
  const { root, checkpoint } = await fixture()
  const sibling = `${PLAN.relPath}/tasks/0103-sub-a.md`
  await writeFile(
    join(root, sibling),
    "---\nid: sub-a\nstatus: planned\nmerged_as: ''\n---\n# Requirements\n\nSibling proof.\n",
  )
  checkpoint.base = await commitAll(root, "chore: fixture")
  checkpoint.tasks.a = done(checkpoint.base)
  const progress = TASK.replace("status: todo", "status: done").replace(
    'merged_as: ""',
    `merged_as: "${checkpoint.base}"`,
  )
  await writeFile(join(root, TASK_PATH), progress)
  await commitAll(root, "chore: fixture")
  const inspection = await inspectRunPlanRecord(root, PLAN, checkpoint)
  expect(inspection.changes).toEqual([])
  expect(inspection.documents.map((doc) => doc.path)).toEqual([TASK_PATH])
})

test("a progress document replaced with a FIFO is a changed record the repair restores, never a read that waits for a writer", async () => {
  const { root, checkpoint } = await fixture()
  const status = join(root, PLAN.relPath, "STATUS.md")
  await writeFile(status, "---\nstatus: in_progress\n---\n# Status\n")
  await commitAll(root, "chore: progress")
  await rm(status)
  expect((await sh(join(root, PLAN.relPath), "mkfifo STATUS.md")).code).toBe(0)
  const inspection = await within(
    inspectRunPlanRecord(root, PLAN, checkpoint),
    "the record inspection",
  )
  expect(inspection.changes).toContain(`${PLAN.relPath}/STATUS.md`)
  await within(repairRunPlanRecord(root, PLAN, checkpoint), "the record repair")
  expect((await lstat(status)).isFile()).toBe(true)
  expect(await readFile(status, "utf8")).toContain("status: in_progress")
  expect(await gitOk(root, ["status", "--porcelain"])).toBe("")
})
