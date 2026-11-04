import { describe, expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { revParse } from "../src/gitRepository.ts"
import { commitAll } from "../src/gitTree.ts"
import { planRecordIntegrityIssues } from "../src/planRecord.ts"
import { taskPacketDocument } from "../src/planRecordDocuments.ts"
import { repairedPlanDocument } from "../src/planRecordRepair.ts"
import { recordPlanRun } from "../src/status.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"

const PLAN_REL = join("docs", "plans", "0001-test")
const TASK_FILE = join(PLAN_REL, "tasks", "0101-a.md")
/** A Factory runs section up to the next section heading. */
const RUNS_SECTION = /## Factory runs[\s\S]*?(?=## Notes)/u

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

describe("plan-record integrity: STATUS.md run notes", () => {
  const statusPath = join(PLAN_REL, "STATUS.md")
  const approvedStatus =
    "---\nstatus: todo\n---\n# Status\n\n## Factory runs\n\n- 2026-01-01 00:00:00Z — approved run\n\n## Notes\n\nApproved prose.\n"

  async function statusRepo(): Promise<string> {
    const root = await makeRepo()
    await writeFile(join(root, statusPath), approvedStatus)
    await commitAll(root, "test: status with runs")
    return root
  }

  test("tolerates entries the factory appends to the runs section", async () => {
    const root = await statusRepo()
    const approved = await revParse(root, "HEAD")
    await recordPlanRun(join(root, PLAN_REL), "completed 2/2")
    await recordPlanRun(join(root, PLAN_REL), "rerun")
    const current = await commitAll(root, "chore: record runs")
    expect(await planRecordIntegrityIssues(root, PLAN_REL, approved, current)).toEqual([])
  })

  test.each([
    [
      "approved prose after the runs section",
      approvedStatus.replace("Approved prose.", "Rewritten."),
    ],
    ["an approved run note", approvedStatus.replace("approved run", "forged run")],
    [
      "an approved run note extended in place",
      approvedStatus.replace("approved run", "approved run, waived"),
    ],
    ["a new section after the runs section", `${approvedStatus}\n## Extra\n\nNew requirement.\n`],
    ["the runs section", approvedStatus.replace(RUNS_SECTION, "")],
  ])("flags a change to %s", async (_label, text) => {
    const root = await statusRepo()
    expect(await issuesAfter(root, statusPath, text)).toEqual([
      `${statusPath}: changed beyond the factory's status fields`,
    ])
  })

  test("repair keeps approved sections and only run notes that extend the approved ones", () => {
    const extended = approvedStatus
      .replace("approved run\n", "approved run\n- 2026-01-02 00:00:00Z — later run\n")
      .replace("Approved prose.", "Tampered prose.")
    const repaired = repairedPlanDocument(statusPath, approvedStatus, extended, PLAN_REL)
    expect(repaired).toContain("approved run\n- 2026-01-02 00:00:00Z — later run\n\n## Notes")
    expect(repaired).toContain("Approved prose.")
    expect(repaired).not.toContain("Tampered")
    const rewritten = approvedStatus.replace("approved run", "forged run")
    expect(repairedPlanDocument(statusPath, approvedStatus, rewritten, PLAN_REL)).toBe(
      approvedStatus,
    )
  })
})

describe("plan-record integrity: plan paths containing a tasks segment", () => {
  const nestedPlan = join("work", "tasks", "0001-x")

  test("plan documents are not classified as task packets", async () => {
    const root = await makeRepo(nestedPlan)
    const plan = join(nestedPlan, "PLAN.md")
    const original = await readFile(join(root, plan), "utf8")
    expect(
      await issuesAfter(
        root,
        plan,
        original.replace("status: todo", 'status: todo\nmerged_as: "x"'),
        nestedPlan,
      ),
    ).toEqual([`${plan}: changed beyond the factory's status fields`])
    const approved = await revParse(root, "HEAD")
    await recordPlanRun(join(root, nestedPlan), "completed")
    const current = await commitAll(root, "chore: record run")
    expect(await planRecordIntegrityIssues(root, nestedPlan, approved, current)).toEqual([])
  })

  test("repair copies merged_as only into task packets", () => {
    const plan = join(nestedPlan, "PLAN.md")
    const approved = "---\nstatus: todo\n---\n# Scope\n"
    const current = '---\nstatus: completed\nmerged_as: "abc"\n---\n# Scope\n'
    const expected = "---\nstatus: completed\n---\n# Scope\n"
    expect(repairedPlanDocument(plan, approved, current, nestedPlan)).toBe(expected)
    const task = join(nestedPlan, "tasks", "0101-a.md")
    const repaired = repairedPlanDocument(
      task,
      TASK("a"),
      TASK("a").replace('merged_as: ""', 'merged_as: "abc"'),
      nestedPlan,
    )
    expect(repaired).toContain('merged_as: "abc"')
  })
})

test("rebuilding a document retains progress and run notes, but not requirement changes", () => {
  const approved = "# Status\n\nApproved scope.\n"
  const current = "---\nstatus: failed\n---\n# Changed scope\n\n## Factory runs\n\n- prior run\n"
  const repaired = repairedPlanDocument(`${PLAN_REL}/STATUS.md`, approved, current, PLAN_REL)
  expect(repaired).toContain("status: failed")
  expect(repaired).toContain("Approved scope.")
  expect(repaired).toContain("## Factory runs\n\n- prior run")
  expect(repaired).not.toContain("Changed scope")
  expect(repairedPlanDocument(`${PLAN_REL}/ARCHITECTURE.md`, approved, current, PLAN_REL)).toBe(
    approved,
  )
  expect(repairedPlanDocument(TASK_FILE, TASK("a"), undefined, PLAN_REL)).toBe(TASK("a"))
})

test("rebuilding a task keeps approved proof commands byte for byte", () => {
  // Replacer functions keep `$` sequences literal in the fixtures themselves.
  const approved = TASK("a").replace(
    "status: todo",
    () => "status: todo\nchecks: [{name: unit, command: \"printf $'a' && echo $$ $& $`\"}]",
  )
  const current = TASK("a")
    .replace("status: todo", "status: done")
    .replace('merged_as: ""', () => 'merged_as: "$&"')
  const repaired = repairedPlanDocument(TASK_FILE, approved, current, PLAN_REL)
  expect(repaired).toBe(
    approved
      .replace("status: todo", "status: done")
      .replace('merged_as: ""', () => 'merged_as: "$&"'),
  )
})

test("a malformed current header carries no progress into the rebuilt document", () => {
  const approved = TASK("a")
  expect(repairedPlanDocument(TASK_FILE, approved, "---\n- done\n---\n", PLAN_REL)).toBe(approved)
  expect(repairedPlanDocument(TASK_FILE, approved, "---\nstatus: [\n---\n", PLAN_REL)).toBe(
    approved,
  )
})

test("progress recovery replaces whitespace-formatted YAML keys without duplicating them", () => {
  const approved = TASK("a").replace("status: todo", "status : todo")
  const current = TASK("a").replace("status: todo", "status: done")
  const repaired = repairedPlanDocument(TASK_FILE, approved, current, PLAN_REL)
  expect(repaired).toContain("status: done")
  expect(repaired).not.toContain("status : todo")
})

describe("plan-record integrity: nested Markdown under tasks/", () => {
  const nested = `${PLAN_REL}/tasks/sub/0103-c.md`

  test("a status-only edit in a non-packet file is reported, not masked", async () => {
    const root = await makeRepo()
    await mkdir(join(root, PLAN_REL, "tasks", "sub"), { recursive: true })
    await writeFile(join(root, nested), TASK("c"))
    await commitAll(root, "chore: nested note")
    const edited = TASK("c").replace("status: todo", "status: done")
    expect(await issuesAfter(root, nested, edited)).toEqual([
      `${nested}: changed beyond the factory's status fields`,
    ])
  })

  test("repair does not carry progress into a non-packet file", () => {
    const current = TASK("c")
      .replace("status: todo", "status: done")
      .replace('merged_as: ""', 'merged_as: "abc"')
    expect(repairedPlanDocument(nested, TASK("c"), current, PLAN_REL)).toBe(TASK("c"))
  })
})

test("a task packet document is a direct tasks/ child relative to its own plan directory", () => {
  const plan = "docs/plans/tasks/0001-plan"
  expect(taskPacketDocument(`${plan}/tasks/0101-build.md`, plan)).toBe(true)
  expect(taskPacketDocument(`${plan}/PLAN.md`, plan)).toBe(false)
  expect(taskPacketDocument(`${plan}/STATUS.md`, plan)).toBe(false)
  expect(taskPacketDocument(`${plan}/tasks/nested/0101-build.md`, plan)).toBe(false)
  expect(taskPacketDocument("docs/plans/tasks/0101-build.md", plan)).toBe(false)
  expect(taskPacketDocument(`${plan}-other/tasks/0101-build.md`, plan)).toBe(false)
})

test("a status block added to a frontmatter-less CRLF document keeps CRLF line endings", () => {
  const plan = join(PLAN_REL, "PLAN.md")
  const repaired = repairedPlanDocument(
    plan,
    "# Scope\r\n\r\nApproved.\r\n",
    "---\nstatus: failed\n---\n# Other\n",
    PLAN_REL,
  )
  expect(repaired).toBe("---\r\nstatus: failed\r\n---\r\n# Scope\r\n\r\nApproved.\r\n")
})

/** Any line feed not preceded by a carriage return. */
const BARE_LINE_FEED = /(?<!\r)\n/u

test("repairing a CRLF STATUS.md runs section never mixes in bare LF lines", () => {
  const statusPath = join(PLAN_REL, "STATUS.md")
  const approved = crlf(
    "---\nstatus: todo\n---\n# Plan status\n\n## Factory runs\n\n- a\n\n## Notes\n\nKeep.\n",
  )
  const current = crlf(
    "---\nstatus: completed\n---\n# Plan status\n\n## Factory runs\n\n- a\n- b\n\n## Notes\n\nKeep.\n",
  )
  const repaired = repairedPlanDocument(statusPath, approved, current, PLAN_REL)
  expect(repaired).toBe(current)
  expect(repaired).not.toMatch(BARE_LINE_FEED)
})

/** Convert LF text to CRLF. */
function crlf(text: string): string {
  return text.replaceAll("\n", "\r\n")
}
