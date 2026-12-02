import { describe, expect, spyOn, test } from "bun:test"
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { MERGED_AS_KEY } from "../src/externalKeys.ts"
import { revParse } from "../src/gitRepository.ts"
import { commitAll } from "../src/gitTree.ts"
import { withFrontmatter } from "../src/planFrontmatter.ts"
import { planRecordEntries, planRecordIntegrityIssues } from "../src/planRecord.ts"
import { EXECUTABLE_MODE, initTestRepository, scratchDirectories } from "./execution.ts"

const PLAN_REL = join("docs", "plans", "0001-test")
const TASK_FILE = join(PLAN_REL, "tasks", "0101-a.md")
const SCALE_TEST_TIMEOUT_MS = 30_000
const TASK_NUMBER_WIDTH = 4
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
    const current = await commitAll(root, "chore: record status")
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
      await commitAll(root, "chore: weaken"),
    )
    expect(issues).toHaveLength(1)
    expect(issues[0]).toContain("0101-a.md")
  })
})

test("a quoted status or merged_as key rewritten to the canonical form is tolerated", async () => {
  const root = await makeRepo()
  const task = join(root, TASK_FILE)
  const quoted = (await readFile(task, "utf8"))
    .replace("status: todo", '"status": todo')
    .replace('merged_as: ""', "'merged_as': \"\"")
  await writeFile(task, quoted)
  await commitAll(root, "chore: quoted keys")
  expect(
    await issuesAfter(
      root,
      TASK_FILE,
      withFrontmatter(quoted, { status: "done", [MERGED_AS_KEY]: '"abc"' }),
    ),
  ).toEqual([])
  // Only those two keys are masked: a quoted spelling of another key stays protected.
  const issues = await issuesAfter(root, TASK_FILE, quoted.replace("gated: false", '"gated": true'))
  expect(issues).toHaveLength(1)
})

test("preserves literal control, quoted, Unicode and trailing-space filenames", async () => {
  const root = await makeRepo()
  const names = ["NULL-CONFIG-ORIGIN\tWITH\nCONTROLS.gitconfig", 'quote"\\name', "évidence "]
  await Promise.all(names.map((name) => writeFile(join(root, PLAN_REL, name), "fixture\n")))
  const approved = await commitAll(root, "test: literal filenames")
  const paths = [...(await planRecordEntries(root, approved, PLAN_REL)).keys()]
  for (const name of names) {
    expect(paths).toContain(`${PLAN_REL}/${name}`)
  }
  await writeFile(join(root, PLAN_REL, names[0]), "changed\n")
  const current = await commitAll(root, "test: changed literal fixture")
  expect(await planRecordIntegrityIssues(root, PLAN_REL, approved, current)).toEqual([
    `${PLAN_REL}/${names[0]}: changed beyond the factory's status fields`,
  ])
})

test("detects executable mode changes and binary fixture changes", async () => {
  const root = await makeRepo()
  const binary = `${PLAN_REL}/fixture.bin`
  await writeFile(join(root, binary), Buffer.from("00ff80", "hex"))
  const approved = await commitAll(root, "test: binary fixture")
  await writeFile(join(root, binary), Buffer.from("00fe80", "hex"))
  await chmod(join(root, TASK_FILE), EXECUTABLE_MODE)
  const current = await commitAll(root, "test: changed binary and mode")
  const issues = await planRecordIntegrityIssues(root, PLAN_REL, approved, current)
  expect(issues).toContain(`${binary}: changed beyond the factory's status fields`)
  expect(issues).toContain(`${TASK_FILE}: changed plan record file mode`)
})

test("a missing changed blob is a hard error, never a clean comparison", async () => {
  const root = await makeRepo()
  const approved = await revParse(root, "HEAD")
  await writeFile(join(root, TASK_FILE), `${TASK("a")}\nChanged requirements.\n`)
  const current = await commitAll(root, "test: unreadable changed blob")
  const oid = await revParse(root, `${current}:${TASK_FILE}`)
  const ObjectDirectoryLength = 2
  await rm(
    join(
      root,
      ".git/objects",
      oid.slice(0, ObjectDirectoryLength),
      oid.slice(ObjectDirectoryLength),
    ),
  )
  await expect(planRecordIntegrityIssues(root, PLAN_REL, approved, current)).rejects.toThrow(
    "git show",
  )
})

test(
  "large plans skip unchanged blobs and serialize changed progress reads",
  async () => {
    const root = await makeRepo()
    const LargePlanTasks = 350
    const paths = Array.from(
      { length: LargePlanTasks },
      (_, index) => `${PLAN_REL}/tasks/${String(index).padStart(TASK_NUMBER_WIDTH, "0")}-scale.md`,
    )
    await Promise.all(paths.map((path) => writeFile(join(root, path), TASK("scale"))))
    const approved = await commitAll(root, "test: large plan")
    const gitModule = await import("../src/git.ts")
    const original = gitModule.gitOk
    let active = 0
    let maximum = 0
    let reads = 0
    const spy = spyOn(gitModule, "gitOk").mockImplementation(async (repo, args, options) => {
      if (args[0] !== "show") {
        return original(repo, args, options)
      }
      reads += 1
      active += 1
      maximum = Math.max(maximum, active)
      try {
        return await original(repo, args)
      } finally {
        active -= 1
      }
    })
    try {
      expect(await planRecordIntegrityIssues(root, PLAN_REL, approved, approved)).toEqual([])
      expect(reads).toBe(0)
      await Promise.all(
        paths.map((path) =>
          writeFile(join(root, path), TASK("scale").replace("status: todo", "status: in_review")),
        ),
      )
      const current = await commitAll(root, "test: large plan progress")
      expect(await planRecordIntegrityIssues(root, PLAN_REL, approved, current)).toEqual([])
      expect(reads).toBe(LargePlanTasks * 2)
      expect(maximum).toBe(1)
    } finally {
      spy.mockRestore()
    }
  },
  SCALE_TEST_TIMEOUT_MS,
)

test("flags a deleted or added packet", async () => {
  const root = await makeRepo()
  const approved = await revParse(root, "HEAD")
  await rm(join(root, PLAN_REL, "tasks", "0102-b.md"))
  await writeFile(join(root, PLAN_REL, "tasks", "0103-c.md"), TASK("c"))
  const issues = await planRecordIntegrityIssues(
    root,
    PLAN_REL,
    approved,
    await commitAll(root, "chore: reshape"),
  )
  expect(issues.some((issue) => issue.includes("0102-b.md: deleted"))).toBe(true)
  expect(issues.some((issue) => issue.includes("0103-c.md: added"))).toBe(true)
})
