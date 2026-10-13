import { afterEach, describe, expect, test } from "bun:test"
import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { git, revParse } from "../src/git.ts"
import {
  planRecordIntegrityIssues,
  repairedPlanDocument,
  restorePlanRecord,
} from "../src/planRecord.ts"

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

function sh(cwd: string, command: string): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    execFile("/bin/bash", ["-c", command], { cwd }, (error, stdout, stderr) => {
      resolve({
        code: (error as { code?: number } | null)?.code ?? 0,
        output: `${stdout}\n${stderr}`,
      })
    })
  })
}

/** Stage and commit everything, returning the new HEAD. */
async function commit(root: string, message: string): Promise<string> {
  await sh(root, `git add -A && git commit -qm '${message}'`)
  return revParse(root, "HEAD")
}

const pathExists = (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  )

let roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
  roots = []
})

/** A git repository carrying the approved plan record, committed on main. */
async function makeRepo(): Promise<string> {
  const root = join(tmpdir(), `makina-plan-record-${randomUUID()}`)
  roots.push(root)
  const planDir = join(root, PLAN_REL)
  await mkdir(join(planDir, "tasks"), { recursive: true })
  await writeFile(join(planDir, "PLAN.md"), "---\nobjective: test\nstatus: todo\n---\n# Scope\n")
  await writeFile(join(planDir, "ARCHITECTURE.md"), "# Architecture\n")
  await writeFile(join(planDir, "STATUS.md"), "---\nstatus: todo\n---\n# Status\n")
  await writeFile(join(planDir, "tasks", "0101-a.md"), TASK("a"))
  await writeFile(join(planDir, "tasks", "0102-b.md"), TASK("b"))
  await sh(
    root,
    "git init -q -b main && git config user.email t@e.invalid && git config user.name test && git add -A && git commit -qm 'chore: approved plan'",
  )
  return root
}

describe("plan-record integrity: host-owned fields", () => {
  test("tolerates the status and merged_as fields the factory writes", async () => {
    const root = await makeRepo()
    const approved = await revParse(root, "HEAD")
    const task = join(root, TASK_FILE)
    await writeFile(
      task,
      (await readFile(task, "utf8"))
        .replace("status: todo", "status: done")
        .replace('merged_as: ""', 'merged_as: "abc"'),
    )
    const plan = join(root, PLAN_REL, "PLAN.md")
    await writeFile(
      plan,
      (await readFile(plan, "utf8")).replace("status: todo", "status: completed"),
    )
    const current = await commit(root, "chore: record status")
    expect(await planRecordIntegrityIssues(root, PLAN_REL, approved, current)).toEqual([])
  })

  test("flags a rewritten task body", async () => {
    const root = await makeRepo()
    const approved = await revParse(root, "HEAD")
    const task = join(root, TASK_FILE)
    await writeFile(
      task,
      (await readFile(task, "utf8")).replace(
        "- **Done when:** `bun run checks/a.ts` exits 0. [INV-1]",
        "- **Done when:** true.",
      ),
    )
    const issues = await planRecordIntegrityIssues(
      root,
      PLAN_REL,
      approved,
      await commit(root, "chore: weaken"),
    )
    expect(issues).toHaveLength(1)
    expect(issues[0]).toContain("0101-a.md")
  })
})

describe("plan-record integrity: record shape", () => {
  test("flags a deleted or added packet", async () => {
    const root = await makeRepo()
    const approved = await revParse(root, "HEAD")
    await rm(join(root, PLAN_REL, "tasks", "0102-b.md"))
    await writeFile(join(root, PLAN_REL, "tasks", "0103-c.md"), TASK("c"))
    const issues = await planRecordIntegrityIssues(
      root,
      PLAN_REL,
      approved,
      await commit(root, "chore: reshape"),
    )
    expect(issues.some((issue) => issue.includes("0102-b.md: deleted"))).toBe(true)
    expect(issues.some((issue) => issue.includes("0103-c.md: added"))).toBe(true)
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
    expect(await pathExists(added)).toBe(false)
    expect(await pathExists(outside)).toBe(true)
    const status = await git(root, ["status", "--porcelain", "--", PLAN_REL])
    expect(status.stdout.trim()).toBe("")
  })
})

test("rebuilding a document retains progress and run notes, but not requirement changes", () => {
  const approved = "# Status\n\nApproved scope.\n"
  const current = "---\nstatus: failed\n---\n# Changed scope\n\n## Factory runs\n\n- prior run\n"
  const repaired = repairedPlanDocument(`${PLAN_REL}/STATUS.md`, approved, current)
  expect(repaired).toContain("status: failed")
  expect(repaired).toContain("Approved scope.")
  expect(repaired).toContain("## Factory runs\n\n- prior run")
  expect(repaired).not.toContain("Changed scope")
  expect(repairedPlanDocument(`${PLAN_REL}/ARCHITECTURE.md`, approved, current)).toBe(approved)
  expect(repairedPlanDocument(TASK_FILE, TASK("a"))).toBe(TASK("a"))
})

test("progress recovery replaces whitespace-formatted YAML keys without duplicating them", () => {
  const approved = TASK("a").replace("status: todo", "status : todo")
  const current = TASK("a").replace("status: todo", "status: done")
  const repaired = repairedPlanDocument(TASK_FILE, approved, current)
  expect(repaired).toContain("status: done")
  expect(repaired).not.toContain("status : todo")
})
