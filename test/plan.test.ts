import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { loadPlan, withFrontmatter } from "../src/plan.ts"

let dir = ""

afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true })
  dir = ""
})

const TASK = (name: string, id: string, overrides: Record<string, string> = {}) => {
  const fields: Record<string, string> = {
    id,
    title: '"T"',
    workstream: '"0001"',
    kind: "task",
    "depends_on": "[]",
    gated: "false",
    status: "todo",
    merged_as: '""',
    ...overrides,
  }
  const frontmatter = Object.entries(fields).map(([key, value]) => `${key}: ${value}`).join("\n") + `\ntouches:\n  - src/${id}.rs`
  return { name, frontmatter, body: "`cargo test -p a` passes and proves the module. [INV-1]" }
}

async function makePlan(tasks: Array<{ name: string; frontmatter: string; body: string }>, extra?: { architecture?: string }): Promise<string> {
  dir = join(tmpdir(), `makina-plan-test-${Math.random().toString(36).slice(2)}`)
  const planDir = join(dir, "docs", "plans", "0001-test")
  await mkdir(join(planDir, "tasks"), { recursive: true })
  await writeFile(join(planDir, "SCOPE.md"), "# scope\n")
  await writeFile(
    join(planDir, "ARCHITECTURE.md"),
    extra?.architecture ??
      "# architecture\n\n## Invariants\n\n| id | invariant | guards | enforced at |\n|---|---|---|---|\n| INV-1 | it works | `add(` | tests |\n\n## State\n\nNone — nothing.\n\n## Untrusted inputs\n\nNone — nothing.\n",
  )
  await writeFile(join(planDir, "STATUS.md"), "# status\n")
  for (const task of tasks) {
    await writeFile(
      join(planDir, "tasks", task.name),
      `---\n${task.frontmatter}\n---\n# title\n\n**Steps:**\n1. step.\n\n- **Done when:** ${task.body}\n`,
    )
  }
  return planDir
}

describe("plan loading", () => {
  test("loads a valid plan and validates the DAG", async () => {
    const planDir = await makePlan([TASK("0101-a.md", "a"), TASK("0102-b.md", "b", { "depends_on": "[a]" })])
    const plan = await loadPlan(planDir)
    expect(plan.slug).toBe("0001-test")
    expect(plan.tasks).toHaveLength(2)
    expect(plan.tasks[0].id).toBe("a")
    expect(plan.tasks[0].doneWhen).toContain("cargo test")
    expect(plan.tasks[1].dependsOn).toEqual(["a"])
  })

  test("treats planned as the canonical todo status", async () => {
    const planDir = await makePlan([TASK("0101-a.md", "a", { status: "planned" })])
    const plan = await loadPlan(planDir)
    expect(plan.tasks[0].status).toBe("todo")
  })

  test("refuses missing layout documents", async () => {
    const planDir = await makePlan([TASK("0101-a.md", "a")])
    await rm(join(planDir, "SCOPE.md"))
    await expect(loadPlan(planDir)).rejects.toThrow(/SCOPE.md/)
    await writeFile(join(planDir, "SCOPE.md"), "# scope\n")
    await rm(join(planDir, "STATUS.md"))
    await expect(loadPlan(planDir)).rejects.toThrow(/STATUS.md/)
    await writeFile(join(planDir, "STATUS.md"), "# status\n")
    await rm(join(planDir, "tasks"), { recursive: true })
    await expect(loadPlan(planDir)).rejects.toThrow(/monolithic/)
  })

  test("refuses missing architecture declarations", async () => {
    const planDir = await makePlan([TASK("0101-a.md", "a")], { architecture: "# architecture\n\n## Invariants\n\nNone — none.\n" })
    await expect(loadPlan(planDir)).rejects.toThrow(/## State/)
  })

  test("refuses cycles", async () => {
    const planDir = await makePlan([
      TASK("0101-a.md", "a", { "depends_on": "[b]" }),
      TASK("0102-b.md", "b", { "depends_on": "[a]" }),
    ])
    await expect(loadPlan(planDir)).rejects.toThrow(/cycle/)
  })

  test("refuses unknown dependencies and duplicate ids", async () => {
    const planDir = await makePlan([TASK("0101-a.md", "a", { "depends_on": "[nope]" })])
    await expect(loadPlan(planDir)).rejects.toThrow(/unknown task 'nope'/)
    const planDir2 = await makePlan([TASK("0101-a.md", "a"), TASK("0102-a.md", "a")])
    await expect(loadPlan(planDir2)).rejects.toThrow(/duplicate task id/)
  })

  test("refuses all-gated plans but skips mixed gated tasks", async () => {
    const planDir = await makePlan([TASK("0101-a.md", "a", { gated: "true" }), TASK("0102-b.md", "b", { gated: "true" })])
    await expect(loadPlan(planDir)).rejects.toThrow(/every task is gated/)
    const planDir2 = await makePlan([TASK("0101-a.md", "a", { gated: "true" }), TASK("0102-b.md", "b")])
    const plan = await loadPlan(planDir2)
    expect(plan.tasks.filter((t) => t.gated)).toHaveLength(1)
  })

  test("refuses filename/frontmatter id mismatch and bad status", async () => {
    const planDir = await makePlan([TASK("0101-a.md", "zzz")])
    await expect(loadPlan(planDir)).rejects.toThrow(/does not match frontmatter id/)
    const planDir2 = await makePlan([TASK("0101-a.md", "a", { status: "weird" })])
    await expect(loadPlan(planDir2)).rejects.toThrow(/status must be/)
  })

  test("done tasks must carry merged_as; missing or doubled Done when refused", async () => {
    const planDir = await makePlan([TASK("0101-a.md", "a", { status: "done", merged_as: '""' })])
    await expect(loadPlan(planDir)).rejects.toThrow(/merged_as/)
    const planDir2 = await makePlan([TASK("0101-a.md", "a", { status: "done", merged_as: '"abc123"' })])
    const plan = await loadPlan(planDir2)
    expect(plan.tasks[0].status).toBe("done")
    const planDir3 = await makePlan([{ name: "0101-a.md", frontmatter: TASK("0101-a.md", "a").frontmatter, body: "`cargo test -p a` passes\n- **Done when:** also this" }])
    await expect(loadPlan(planDir3)).rejects.toThrow(/more than one/)
  })
})

describe("frontmatter updates", () => {
  test("updates fields in place", () => {
    const text = `---\nid: a\nstatus: todo\nmerged_as: ""\n---\n# body\n`
    const next = withFrontmatter(text, { status: "done", merged_as: '"abc"' })
    expect(next).toContain("status: done")
    expect(next).toContain('merged_as: "abc"')
    expect(next).not.toContain("status: todo")
  })

  test("appends unknown fields at the end of the block", () => {
    const text = `---\nid: a\n---\nbody`
    const next = withFrontmatter(text, { gated: "false" })
    expect(next).toContain("gated: false")
    expect(next).toMatch(/^---\n.*\n---\nbody$/s)
  })
})
