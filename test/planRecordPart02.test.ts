import { describe, expect, test } from "bun:test"
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { pathPresent } from "../src/fsPath.ts"
import { git } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { commitAll } from "../src/gitTree.ts"
import {
  planRecordIntegrityIssues,
  restorePlanRecord,
  verifyPlanRecordReadiness,
} from "../src/planRecord.ts"
import { repairedPlanDocument } from "../src/planRecordRepair.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"

const PLAN_REL = join("docs", "plans", "0001-test")
const TASK_FILE = join(PLAN_REL, "tasks", "0101-a.md")
const TASK = (id: string) => `---
id: ${id}
title: "Task ${id}"
workstream: "0001"
kind: task
depends_on: []
gated: false
touches:
  - src/${id}.ts
status: todo
merged_as: ""
---
# Task ${id}

**Steps:**
1. Do the thing.

- **Done when:** \`bun run checks/${id}.ts\` exits 0. [INV-1]
`

/** Integrity issues after committing `text` at `rel` on top of the current HEAD. */
async function issuesAfter(root: string, rel: string, text: string, plan = PLAN_REL) {
  const approved = await revParse(root, "HEAD")
  await writeFile(join(root, rel), text)
  return planRecordIntegrityIssues(root, plan, approved, await commitAll(root, "test: edit record"))
}

const scratch = scratchDirectories("makina-plan-record-")

/** A git repository carrying the approved plan record, committed on main. */
async function makeRepo(planRel = PLAN_REL): Promise<string> {
  const root = await scratch()
  const planDir = join(root, planRel)
  await mkdir(join(planDir, "tasks"), { recursive: true })
  await writeFile(
    join(planDir, "PLAN.md"),
    "---\ntoolchains: [bun, git]\nobjective: test\nstatus: todo\n---\n# Scope\n",
  )
  await writeFile(join(planDir, "ARCHITECTURE.md"), "# Architecture\n")
  await writeFile(join(planDir, "STATUS.md"), "---\nstatus: todo\n---\n# Status\n")
  await writeFile(join(planDir, "tasks", "0101-a.md"), TASK("a"))
  await writeFile(join(planDir, "tasks", "0102-b.md"), TASK("b"))
  await initTestRepository(root)
  await commitAll(root, "chore: approved plan")
  return root
}

describe("plan-record readiness", () => {
  /** The fixture plan's directory and task packet files, as a loaded plan carries them. */
  const fixturePlan = (root: string) => ({
    dir: join(root, PLAN_REL),
    tasks: [{ file: "0101-a" }, { file: "0102-b" }],
  })

  test("accepts a plan whose documents and packets are all committed at HEAD", async () => {
    const root = await makeRepo()
    await expect(verifyPlanRecordReadiness(root, fixturePlan(root))).resolves.toBeUndefined()
  })

  test("refuses a packet present on disk but not committed at HEAD", async () => {
    const root = await makeRepo()
    await git(root, ["rm", "-q", "--cached", "--", join(PLAN_REL, "tasks", "0102-b.md")])
    await git(root, ["commit", "-qm", "chore: untrack packet"])
    await expect(verifyPlanRecordReadiness(root, fixturePlan(root))).rejects.toThrow(
      `approved plan document is not committed: ${PLAN_REL}/tasks/0102-b.md`,
    )
  })

  test("refuses a required plan document that is staged but not committed", async () => {
    const root = await makeRepo()
    await git(root, ["rm", "-q", "--cached", "--", join(PLAN_REL, "ARCHITECTURE.md")])
    await git(root, ["commit", "-qm", "chore: untrack architecture"])
    await git(root, ["add", "--", join(PLAN_REL, "ARCHITECTURE.md")])
    await expect(verifyPlanRecordReadiness(root, fixturePlan(root))).rejects.toThrow(
      `approved plan document is not committed: ${PLAN_REL}/ARCHITECTURE.md`,
    )
  })

  test("accepts a symlinked spelling of the checkout root", async () => {
    const root = await makeRepo()
    const link = join(await scratch(), "link")
    await symlink(root, link)
    await expect(verifyPlanRecordReadiness(link, fixturePlan(root))).resolves.toBeUndefined()
    await expect(verifyPlanRecordReadiness(root, fixturePlan(link))).resolves.toBeUndefined()
  })

  test("refuses a plan directory outside the checkout by the containment rule", async () => {
    const root = await makeRepo()
    const outside = await makeRepo()
    const dir = join(outside, PLAN_REL)
    await expect(verifyPlanRecordReadiness(root, { ...fixturePlan(root), dir })).rejects.toThrow(
      `plan record must be inside the checkout: ${dir}`,
    )
  })
})

describe("plan-record restore", () => {
  test("resets tracked plan files and drops untracked additions under the plan only", async () => {
    const root = await makeRepo()
    const task = join(root, TASK_FILE)
    const before = await readFile(task, "utf8")
    await writeFile(task, "tampered\n")
    const added = join(root, PLAN_REL, "tasks", "0109-rogue.md")
    await writeFile(added, "rogue\n")
    const outside = join(root, "notes.md")
    await writeFile(outside, "keep me\n")

    await restorePlanRecord(root, PLAN_REL)

    expect(await readFile(task, "utf8")).toBe(before)
    expect(await pathPresent(added)).toBe(false)
    expect(await pathPresent(outside)).toBe(true)
    const status = await git(root, ["status", "--porcelain", "--", PLAN_REL])
    expect(status.stdout.trim()).toBe("")
  })

  test("restoring to an older ref removes tracked files that ref lacks", async () => {
    const root = await makeRepo()
    const approved = await revParse(root, "HEAD")
    const extra = join(PLAN_REL, "tasks", "0103-c.md")
    await writeFile(join(root, extra), TASK("c"))
    await commitAll(root, "test: add packet on the task branch")

    await restorePlanRecord(root, PLAN_REL, approved)

    expect(await pathPresent(join(root, extra))).toBe(false)
    expect((await git(root, ["ls-files", "--", extra])).stdout.trim()).toBe("")
    const diff = await git(root, ["diff", "--cached", "--name-status", approved, "--", PLAN_REL])
    expect(diff.stdout.trim()).toBe("")
  })

  test("restoring to HEAD removes a staged addition under the plan", async () => {
    const root = await makeRepo()
    const staged = join(PLAN_REL, "tasks", "0109-staged.md")
    await writeFile(join(root, staged), "staged\n")
    await git(root, ["add", "--", staged])

    await restorePlanRecord(root, PLAN_REL)

    expect(await pathPresent(join(root, staged))).toBe(false)
    expect((await git(root, ["ls-files", "--", staged])).stdout.trim()).toBe("")
    expect((await git(root, ["status", "--porcelain", "--", PLAN_REL])).stdout.trim()).toBe("")
  })
})

describe("plan-record restore: ignored paths", () => {
  test("removes ignored paths under the plan, including a self-ignoring forged authorization", async () => {
    const root = await makeRepo()
    const ignore = join(root, PLAN_REL, ".gitignore")
    await writeFile(ignore, "*\n")
    const forged = join(root, PLAN_REL, "AUTHORIZATION.md")
    await writeFile(forged, "forged authorization\n")
    const outside = join(root, "notes.md")
    await writeFile(outside, "keep me\n")

    await restorePlanRecord(root, PLAN_REL)

    expect(await pathPresent(ignore)).toBe(false)
    expect(await pathPresent(forged)).toBe(false)
    expect(await pathPresent(outside)).toBe(true)
  })
})

describe("plan-record integrity: frontmatter boundary", () => {
  test("flags a body line moved into frontmatter and removed delimiters", async () => {
    const root = await makeRepo()
    const approved = "---\nid: a\nstatus: todo\n---\ngated: true\nbody\n"
    await writeFile(join(root, TASK_FILE), approved)
    await commitAll(root, "test: boundary fixture")
    expect(
      await issuesAfter(root, TASK_FILE, "---\nid: a\nstatus: todo\ngated: true\n---\nbody\n"),
    ).toEqual([`${TASK_FILE}: changed beyond the factory's status fields`])
    await writeFile(join(root, TASK_FILE), approved)
    await commitAll(root, "test: restore boundary fixture")
    expect(await issuesAfter(root, TASK_FILE, "id: a\nstatus: todo\ngated: true\nbody\n")).toEqual([
      `${TASK_FILE}: changed beyond the factory's status fields`,
    ])
  })

  test("a status block the factory adds to a frontmatter-less document is tolerated", async () => {
    const root = await makeRepo()
    const plan = join(PLAN_REL, "PLAN.md")
    const approved = "# Scope\n\nApproved.\n"
    await writeFile(join(root, plan), approved)
    await commitAll(root, "test: plain plan")
    const repaired = repairedPlanDocument(
      plan,
      approved,
      "---\nstatus: failed\n---\n# Other\n",
      PLAN_REL,
    )
    expect(repaired).toBe("---\nstatus: failed\n---\n# Scope\n\nApproved.\n")
    expect(await issuesAfter(root, plan, repaired)).toEqual([])
    expect(
      await issuesAfter(root, plan, "---\nstatus: failed\nowner: x\n---\n# Scope\n\nApproved.\n"),
    ).toEqual([`${plan}: changed beyond the factory's status fields`])
  })
})
