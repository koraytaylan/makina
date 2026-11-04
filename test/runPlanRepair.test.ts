import { afterEach, expect, test } from "bun:test"
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { registeredTask } from "../src/checkpoint.ts"
import { fixtureScratchRoot } from "../src/execution.ts"
import { gitOk } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { commitAll } from "../src/gitTree.ts"
import { inspectRunPlanRecord, repairRunPlanRecord } from "../src/repair.ts"
import type { Checkpoint, TaskCheckpoint } from "../src/types.ts"
import { EXECUTABLE_MODE, initTestRepository, removeFixtures } from "./execution.ts"

const PLAN = { slug: "0001-test", relPath: "docs/plans/0001-test" }
const TASK_PATH = `${PLAN.relPath}/tasks/0101-a.md`
const TASK = '---\nid: a\nstatus: todo\nmerged_as: ""\n---\n# Requirements\n\nRun the real proof.\n'
const roots: string[] = []

afterEach(async () => {
  await removeFixtures(roots.splice(0))
})

async function fixture(): Promise<{
  root: string
  checkpoint: Pick<Checkpoint, "base" | "planApproved" | "tasks">
}> {
  const root = join(fixtureScratchRoot(), `makina-run-repair-${crypto.randomUUID()}`)
  roots.push(root)
  await mkdir(join(root, PLAN.relPath, "tasks"), { recursive: true })
  await writeFile(join(root, TASK_PATH), TASK)
  await writeFile(join(root, PLAN.relPath, "PLAN.md"), "# Approved plan\n")
  await writeFile(join(root, PLAN.relPath, "ARCHITECTURE.md"), "# Approved architecture\n")
  await writeFile(join(root, PLAN.relPath, "STATUS.md"), "---\nstatus: todo\n---\n# Status\n")
  await initTestRepository(root)
  return { root, checkpoint: { base: await commitAll(root, "chore: fixture"), tasks: {} } }
}

const TASK_BRANCH = `makina/${PLAN.slug}/a`

/** A task the checkpoint saw land on `branch` but whose completion save was lost. */
function landing(branch = TASK_BRANCH): TaskCheckpoint {
  return { ...done(), stage: "land", landingOid: undefined, branch }
}

function done(landingOid?: string): TaskCheckpoint {
  return { ...registeredTask(), stage: "done", landingOid }
}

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

test("an approved packet without a task id fails with a named record error", async () => {
  const { root, checkpoint } = await fixture()
  const packet = `${PLAN.relPath}/tasks/0102-nameless.md`
  await writeFile(join(root, packet), "---\nstatus: planned\n---\n# Requirements\n")
  checkpoint.base = await commitAll(root, "chore: fixture")
  await writeFile(join(root, packet), "---\nstatus: done\n---\n# Requirements\n")
  await commitAll(root, "chore: fixture")
  await expect(repairRunPlanRecord(root, PLAN, checkpoint)).rejects.toThrow(
    `cannot repair task record ${packet}: approved packet has no task id`,
  )
})

test("an approved packet with malformed frontmatter fails with a named record error", async () => {
  const { root, checkpoint } = await fixture()
  const packet = `${PLAN.relPath}/tasks/0102-malformed.md`
  await writeFile(join(root, packet), "---\nid: [unclosed\nstatus: planned\n---\n# Requirements\n")
  checkpoint.base = await commitAll(root, "chore: fixture")
  await writeFile(join(root, packet), "---\nid: malformed\nstatus: done\n---\n# Requirements\n")
  const head = await commitAll(root, "chore: fixture")
  const refusal = repairRunPlanRecord(root, PLAN, checkpoint)
  await expect(refusal).rejects.toThrow(`cannot repair task record ${packet}: `)
  // The parse failure itself is named, not mistaken for a well-formed packet without an id.
  await expect(refusal).rejects.not.toThrow("approved packet has no task id")
  expect(await revParse(root, "HEAD")).toBe(head)
})

test("a plan directory under a tasks/ segment repairs PLAN.md and STATUS.md as plan documents", async () => {
  const plan = { slug: "0001-nested", relPath: "work/tasks/0001-nested" }
  const packet = `${plan.relPath}/tasks/0101-a.md`
  const root = join(fixtureScratchRoot(), `makina-run-repair-${crypto.randomUUID()}`)
  roots.push(root)
  await mkdir(join(root, plan.relPath, "tasks"), { recursive: true })
  await writeFile(join(root, packet), TASK)
  await writeFile(join(root, plan.relPath, "PLAN.md"), "# Approved plan\n")
  await writeFile(join(root, plan.relPath, "STATUS.md"), "---\nstatus: todo\n---\n# Status\n")
  await initTestRepository(root)
  const base = await commitAll(root, "chore: fixture")
  await writeFile(join(root, "implementation.ts"), "export const implemented = true\n")
  const landingOid = await commitAll(root, "chore: fixture")
  const checkpoint = { base, tasks: { a: done(landingOid) } }
  await writeFile(join(root, plan.relPath, "PLAN.md"), "# Rewritten plan\n")
  await writeFile(
    join(root, plan.relPath, "STATUS.md"),
    "---\nstatus: failed\n---\n# Rewritten status\n",
  )
  await commitAll(root, "chore: fixture")
  const report = await repairRunPlanRecord(root, plan, checkpoint)
  expect(report.commit).toBe(await revParse(root, "HEAD"))
  expect(await readFile(join(root, plan.relPath, "PLAN.md"), "utf8")).toBe("# Approved plan\n")
  const status = await readFile(join(root, plan.relPath, "STATUS.md"), "utf8")
  expect(status).toContain("status: failed")
  expect(status).toContain("# Status")
  const repaired = await readFile(join(root, packet), "utf8")
  expect(repaired).toContain("status: done")
  expect(repaired).toContain(`merged_as: "${landingOid}"`)
  expect(await repairRunPlanRecord(root, plan, checkpoint)).toEqual({ changes: [] })
})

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
