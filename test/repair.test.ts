/**
 * Unit tests for /makina-repair: it audits each published plan's status
 * records against the task packets on disk, rewrites the records that are
 * stale, and commits them either on the current branch or on a fresh
 * repair/<date> branch. Real git repositories, no model calls.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { execFile } from "node:child_process"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { noop } from "../src/noop.ts"
import { applyPlanRepairs, scanPlanRepairs } from "../src/repair.ts"
import { readPlanStatusMarker } from "../src/status.ts"

const regexPattern1 = /^repair\/\d{4}-\d{2}-\d{2}$/u

let roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
  roots = []
})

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

async function gitInit(root: string): Promise<void> {
  await sh(
    root,
    "git init -q -b main && git config user.email t@e.invalid && git config user.name test && git add -A && git commit -qm 'chore: seed'",
  )
}

async function board(root: string, rows: string[]): Promise<void> {
  const plansDir = join(root, "docs", "plans")
  await mkdir(plansDir, { recursive: true })
  await writeFile(
    join(plansDir, "STATUS.md"),
    `# Plans — roll-up board\n\n| Plan | Title | Status | Tasks | Outcome | Status doc |\n|---|---|---|---|---|---|\n${rows.join("\n")}\n`,
  )
}

const TASK_DONE = `---
id: a
title: "A"
workstream: "0001"
kind: task
depends_on: []
gated: false
touches:
  - src/a.ts
status: done
merged_as: "abc123"
---
# A

**Steps:**
1. s

- **Done when:** \`bun run x\` exits 0. [INV-1]
`
const TASK_TODO = TASK_DONE.replace("status: done", "status: todo").replace(
  'merged_as: "abc123"',
  'merged_as: ""',
)

/** A published plan with one task in the given final state and stale records. */
async function plan(
  root: string,
  slug: string,
  options: { task?: string; planStatus?: string; statusMarker?: string } = {},
): Promise<void> {
  const dir = join(root, "docs", "plans", slug)
  await mkdir(join(dir, "tasks"), { recursive: true })
  await writeFile(
    join(dir, "PLAN.md"),
    `---\nobjective: a plan\ndepends_on: []\nstatus: ${options.planStatus ?? "todo"}\n---\n# Plan ${slug}\n`,
  )
  await writeFile(
    join(dir, "STATUS.md"),
    options.statusMarker === "none"
      ? "# Plan\n"
      : `---\nstatus: ${options.statusMarker ?? "todo"}\n---\n# Plan ${slug} — status\n`,
  )
  await writeFile(join(dir, "tasks", "0101-a.md"), options.task ?? TASK_DONE)
}

describe("makina repair scan", () => {
  test("a plan whose tasks are all done but whose records say todo is repaired", async () => {
    const root = join(tmpdir(), `makina-repair-${crypto.randomUUID()}`)
    roots.push(root)
    await plan(root, "0001-a")
    await board(root, ["| 0001 | A | 📋 Planned | 0/1 | pending | [status](0001-a/STATUS.md) |"])
    await gitInit(root)

    const scan = await scanPlanRepairs(root)
    expect(scan.repaired.map((r) => r.slug)).toEqual(["0001-a"])
    expect(scan.repaired[0].changes.join(" ")).toContain("PLAN.md status: todo → completed")
    expect(scan.repaired[0].changes.join(" ")).toContain("STATUS.md status: todo → completed")
    expect(scan.repaired[0].changes.join(" ")).toContain("roll-up row: todo → complete")
    expect(scan.healthy).toEqual([])
  })

  test("a plan still in progress is healthy, not repaired", async () => {
    const root = join(tmpdir(), `makina-repair-${crypto.randomUUID()}`)
    roots.push(root)
    await plan(root, "0001-a", { task: TASK_TODO })
    await board(root, [
      "| 0001 | A | 🚧 In progress | 0/1 | pending | [status](0001-a/STATUS.md) |",
    ])
    await gitInit(root)

    const scan = await scanPlanRepairs(root)
    expect(scan.repaired).toEqual([])
    expect(scan.healthy).toEqual(["0001-a"])
  })

  test("a plan recorded complete while tasks remain is flagged, never demoted", async () => {
    const root = join(tmpdir(), `makina-repair-${crypto.randomUUID()}`)
    roots.push(root)
    await plan(root, "0001-a", {
      task: TASK_TODO,
      planStatus: "completed",
      statusMarker: "completed",
    })
    await board(root, ["| 0001 | A | ✅ Complete | 1/1 | ok | [status](0001-a/STATUS.md) |"])
    await gitInit(root)

    const scan = await scanPlanRepairs(root)
    expect(scan.repaired).toEqual([])
    expect(scan.flagged[0]).toContain("recorded as completed but 1 runnable task(s) are not done")
  })
})

test("commits the fixes directly on the current branch", async () => {
  const root = join(tmpdir(), `makina-repair-${crypto.randomUUID()}`)
  roots.push(root)
  await plan(root, "0001-a")
  await board(root, ["| 0001 | A | 📋 Planned | 0/1 | pending | [status](0001-a/STATUS.md) |"])
  await gitInit(root)

  const scan = await scanPlanRepairs(root)
  const report = await applyPlanRepairs(root, scan, noop, "direct")
  expect(report.commit).toBeDefined()
  expect(report.branch).toBeUndefined()

  const branch = await sh(root, "git branch --show-current")
  expect(branch.output.trim()).toBe("main")
  const status = await sh(root, "git status --porcelain")
  expect(status.output.trim()).toBe("")
  // The repaired records are in the committed tree.
  const planDoc = await Bun.file(join(root, "docs", "plans", "0001-a", "PLAN.md")).text()
  expect(planDoc).toContain("status: completed")
  expect(await readPlanStatusMarker(join(root, "docs", "plans", "0001-a"))).toBe("completed")
  const boardText = await Bun.file(join(root, "docs", "plans", "STATUS.md")).text()
  expect(boardText).toContain("✅ Complete")
  expect(boardText).toContain("| 1/1 |")

  // Idempotent: a second scan finds nothing to repair.
  expect((await scanPlanRepairs(root)).repaired).toEqual([])
})

test("commits the fixes on a fresh repair branch", async () => {
  const root = join(tmpdir(), `makina-repair-${crypto.randomUUID()}`)
  roots.push(root)
  await plan(root, "0001-a")
  await board(root, ["| 0001 | A | 📋 Planned | 0/1 | pending | [status](0001-a/STATUS.md) |"])
  await gitInit(root)

  const scan = await scanPlanRepairs(root)
  const report = await applyPlanRepairs(root, scan, noop, "branch")
  expect(report.branch).toMatch(regexPattern1)
  const branch = await sh(root, "git branch --show-current")
  expect(branch.output.trim()).toBe(report.branch!)
  // main is untouched.
  const mainLog = await sh(root, "git log --format='%s' main")
  expect(mainLog.output).toContain("chore: seed")
  expect(mainLog.output).not.toContain("repair plan status records")
})

test("a plan whose STATUS.md lacks frontmatter gains one so the records align", async () => {
  const root = join(tmpdir(), `makina-repair-${crypto.randomUUID()}`)
  roots.push(root)
  await plan(root, "0001-a", { statusMarker: "none" })
  await board(root, ["| 0001 | A | 📋 Planned | 0/1 | pending | [status](0001-a/STATUS.md) |"])
  await gitInit(root)

  const scan = await scanPlanRepairs(root)
  expect(scan.repaired.map((r) => r.slug)).toEqual(["0001-a"])
  await applyPlanRepairs(root, scan, noop, "direct")

  const statusText = await Bun.file(join(root, "docs", "plans", "0001-a", "STATUS.md")).text()
  expect(statusText.startsWith("---\nstatus: completed\n---\n")).toBe(true)
  expect(await readPlanStatusMarker(join(root, "docs", "plans", "0001-a"))).toBe("completed")
  expect((await scanPlanRepairs(root)).repaired).toEqual([])
})

test("refuses to write when the working tree is dirty", async () => {
  const root = join(tmpdir(), `makina-repair-${crypto.randomUUID()}`)
  roots.push(root)
  await plan(root, "0001-a")
  await board(root, ["| 0001 | A | 📋 Planned | 0/1 | pending | [status](0001-a/STATUS.md) |"])
  await gitInit(root)
  const scan = await scanPlanRepairs(root)
  await writeFile(join(root, "dirty.txt"), "uncommitted\n")

  const report = await applyPlanRepairs(root, scan, noop, "direct")
  expect(report.commit).toBeUndefined()
  expect(report.repaired).toEqual([])
  expect(report.flagged.join(" ")).toContain("working tree is not clean")
  const head = await sh(root, "git log --format='%s' -1")
  expect(head.output).toContain("chore: seed")
})

test("malformed task packets cannot disappear from a repair assessment", async () => {
  const root = join(tmpdir(), `makina-repair-${crypto.randomUUID()}`)
  roots.push(root)
  await plan(root, "0001-a")
  await writeFile(join(root, "docs/plans/0001-a/tasks/0102-b.md"), "broken packet\n")
  const scan = await scanPlanRepairs(root)
  expect(scan.repaired).toEqual([])
  await writeFile(
    join(root, "docs/plans/0001-a/tasks/0102-b.md"),
    "---\nstatus: done\nmerged_as: abc\n---\n",
  )
  expect((await scanPlanRepairs(root)).repaired).toEqual([])
})

test("stale scans cannot mark newly unfinished tasks completed", async () => {
  const root = join(tmpdir(), `makina-repair-${crypto.randomUUID()}`)
  roots.push(root)
  await plan(root, "0001-a")
  await gitInit(root)
  const scan = await scanPlanRepairs(root)
  await writeFile(join(root, "docs/plans/0001-a/tasks/0101-a.md"), TASK_TODO)
  await sh(root, "git add -A && git commit -qm 'chore: reopen task'")
  const report = await applyPlanRepairs(root, scan, noop, "direct")
  expect(report.repaired).toEqual([])
  expect(report.commit).toBeUndefined()
  expect(report.flagged.join(" ")).toContain("changed since the scan")
})
