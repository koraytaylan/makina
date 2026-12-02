import { describe, expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { MERGED_AS_KEY } from "../src/externalKeys.ts"
import { revParse } from "../src/gitRepository.ts"
import { commitAll } from "../src/gitTree.ts"
import { withFrontmatter } from "../src/planFrontmatter.ts"
import { planRecordIntegrityIssues } from "../src/planRecord.ts"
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

test("repairing an unchanged CRLF STATUS.md with an empty runs section returns it byte-identical", () => {
  const statusPath = join(PLAN_REL, "STATUS.md")
  const record = "# S\r\n\r\n## Factory runs\r\n## Notes\r\nx\r\n"
  const repaired = repairedPlanDocument(statusPath, record, record, PLAN_REL)
  expect(repaired).not.toContain("\r\r\n")
  expect(repaired).toBe(record)
})

describe("plan-record integrity: a multi-line factory-owned value", () => {
  /** A repository whose approved packet spells its status as a folded block scalar. */
  async function foldedStatusRepo(): Promise<{ root: string; approvedText: string }> {
    const root = await makeRepo()
    const approvedText = TASK("a").replace("status: todo", "status: >-\n  todo")
    await writeFile(join(root, TASK_FILE), approvedText)
    await commitAll(root, "chore: fold status")
    return { root, approvedText }
  }

  test("the host's own whole-value rewrite of status and merged_as is accepted", async () => {
    const { root, approvedText } = await foldedStatusRepo()
    const written = withFrontmatter(approvedText, { status: "done", [MERGED_AS_KEY]: '"abc"' })
    expect(written).not.toContain("  todo")
    expect(await issuesAfter(root, TASK_FILE, written)).toEqual([])
    const repaired = repairedPlanDocument(TASK_FILE, approvedText, written, PLAN_REL)
    expect(repaired).toBe(written)
  })

  test("an edit to an indented line under a different key is still flagged", async () => {
    const { root, approvedText } = await foldedStatusRepo()
    const written = withFrontmatter(approvedText, { status: "done" }).replace(
      "  - src/a.ts",
      "  - src/evil.ts",
    )
    expect(await issuesAfter(root, TASK_FILE, written)).toEqual([
      `${TASK_FILE}: changed beyond the factory's status fields`,
    ])
  })
})
