import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadPlan, validatePlan, withFrontmatter } from "../src/plan.ts"

const regexPattern1 = /## State/u
const regexPattern2 = /PLAN.md/u
const regexPattern3 = /STATUS.md/u
const regexPattern4 = /^---\n.*\n---\nbody$/su
const regexPattern5 = /cycle/u
const regexPattern6 = /depends_on must be a list of plan slugs/u
const regexPattern7 = /does not match frontmatter id/u
const regexPattern8 = /duplicate task id/u
const regexPattern9 = /every task is gated/u
const regexPattern10 = /merged_as/u
const regexPattern11 = /monolithic/u
const regexPattern12 = /more than one/u
const regexPattern13 = /status must be one of/u
const regexPattern14 = /status must be/u
const regexPattern15 = /unknown task 'nope'/u

const dirs: string[] = []

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

const TASK = (name: string, id: string, overrides: Record<string, string> = {}) => {
  const fields: Record<string, string> = {
    id,
    title: '"T"',
    workstream: '"0001"',
    kind: "task",
    depends_on: "[]",
    gated: "false",
    status: "todo",
    merged_as: '""',
    ...overrides,
  }
  const frontmatter = `${Object.entries(fields)
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n")}\ntouches:\n  - src/${id}.rs`
  return {
    name,
    frontmatter,
    body: "`cargo test -p a` passes and proves the module. [INV-1]",
  }
}

async function makePlan(
  tasks: Array<{ name: string; frontmatter: string; body: string }>,
  extra?: { architecture?: string; plan?: string },
): Promise<string> {
  const dir = join(tmpdir(), `makina-plan-test-${crypto.randomUUID()}`)
  dirs.push(dir)
  const planDir = join(dir, "docs", "plans", "0001-test")
  await mkdir(join(planDir, "tasks"), { recursive: true })
  await writeFile(join(planDir, "PLAN.md"), extra?.plan ?? "# scope\n")
  await writeFile(
    join(planDir, "ARCHITECTURE.md"),
    extra?.architecture ??
      "# architecture\n\n## Invariants\n\n| id | invariant | guards | enforced at |\n|---|---|---|---|\n| INV-1 | it works | `add(` | tests |\n\n## State\n\nNone — nothing.\n\n## Untrusted inputs\n\nNone — nothing.\n",
  )
  await writeFile(join(planDir, "STATUS.md"), "# status\n")
  await Promise.all(
    tasks.map((task) =>
      writeFile(
        join(planDir, "tasks", task.name),
        `---\n${task.frontmatter}\n---\n# title\n\n**Steps:**\n1. step.\n\n- **Done when:** ${task.body}\n`,
      ),
    ),
  )
  return planDir
}

test("loads a valid plan and validates the DAG", async () => {
  const planDir = await makePlan([
    TASK("0101-a.md", "a"),
    TASK("0102-b.md", "b", { depends_on: "[a]" }),
  ])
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

test("loads approval-bound task and integration proofs with location-assigned scope", async () => {
  const planDir = await makePlan(
    [TASK("0101-a.md", "a", { checks: '[{name: unit, command: "cargo test -p a"}]' })],
    {
      plan: '---\nobjective: Prove a\nchecks: [{name: group, command: "cargo test"}]\n---\n# Scope\n',
    },
  )
  const plan = await loadPlan(planDir)
  expect(plan.tasks[0].checks).toEqual([
    { name: "unit", command: "cargo test -p a", scope: "task" },
  ])
  expect(plan.checks).toEqual([{ name: "group", command: "cargo test", scope: "integration" }])
})

test("invalid task and integration proof declarations are structural authoring issues", async () => {
  const planDir = await makePlan([TASK("0101-a.md", "a", { checks: "[]" })], {
    plan: '---\nchecks: [{name: group, command: "true"}]\n---\n# Scope\n',
  })
  const result = await validatePlan(planDir)
  expect(result.plan).toBeUndefined()
  expect(result.issues).toContain("PLAN.md: checks must prove an outcome, not run a no-op command")
  expect(result.issues).toContain(
    "0101-a.md: checks must be a non-empty list of named executable proofs",
  )
})

describe("shared mutation paths", () => {
  const sharedTask = (id: string, overrides: Record<string, string> = {}) => {
    const task = TASK(`0101-${id}.md`, id, overrides)
    return { ...task, frontmatter: task.frontmatter.replace(`src/${id}.rs`, "src/shared.rs") }
  }

  test.each([
    ["forward", "[]", "[a]"],
    ["reverse", "[b]", "[]"],
  ])("accepts direct ordering in %s file order", async (_order, aDeps, bDeps) => {
    const planDir = await makePlan([
      sharedTask("a", { depends_on: aDeps }),
      sharedTask("b", { depends_on: bDeps }),
    ])
    expect((await validatePlan(planDir)).issues).toEqual([])
  })

  test("accepts transitive ordering", async () => {
    const planDir = await makePlan([
      sharedTask("a"),
      TASK("0102-b.md", "b", { depends_on: "[a]" }),
      sharedTask("c", { depends_on: "[b]" }),
    ])
    expect((await validatePlan(planDir)).issues).toEqual([])
  })

  test("rejects unordered claims even for completed tasks", async () => {
    const planDir = await makePlan([
      sharedTask("a", { status: "done", merged_as: '"abc123"' }),
      sharedTask("b", { status: "done", merged_as: '"def456"' }),
    ])
    expect((await validatePlan(planDir)).issues).toEqual([
      "tasks 'a' and 'b' both claim 'src/shared.rs' — two intern tasks may not list the same non-lockfile mutation path; sequence them with depends_on or split",
    ])
  })

  test("a shared prerequisite does not order sibling claims", async () => {
    const planDir = await makePlan([
      TASK("0101-base.md", "base"),
      sharedTask("a", { depends_on: "[base]" }),
      sharedTask("b", { depends_on: "[base]" }),
    ])
    expect((await validatePlan(planDir)).issues).toHaveLength(1)
  })

  test("invalid dependency graphs still fail closed", async () => {
    const cycle = await makePlan([
      sharedTask("a", { depends_on: "[b]" }),
      sharedTask("b", { depends_on: "[a]" }),
    ])
    await expect(loadPlan(cycle)).rejects.toThrow(regexPattern5)
    const unknown = await makePlan([
      sharedTask("a", { depends_on: "[nope]" }),
      sharedTask("b", { depends_on: "[a]" }),
    ])
    await expect(loadPlan(unknown)).rejects.toThrow(regexPattern15)
  })
})

test("refuses missing layout documents", async () => {
  const planDir = await makePlan([TASK("0101-a.md", "a")])
  await rm(join(planDir, "PLAN.md"))
  await expect(loadPlan(planDir)).rejects.toThrow(regexPattern2)
  await writeFile(join(planDir, "PLAN.md"), "# scope\n")
  await rm(join(planDir, "STATUS.md"))
  await expect(loadPlan(planDir)).rejects.toThrow(regexPattern3)
  await writeFile(join(planDir, "STATUS.md"), "# status\n")
  await rm(join(planDir, "tasks"), { recursive: true })
  await expect(loadPlan(planDir)).rejects.toThrow(regexPattern11)
})

test("refuses missing architecture declarations", async () => {
  const planDir = await makePlan([TASK("0101-a.md", "a")], {
    architecture: "# architecture\n\n## Invariants\n\nNone — none.\n",
  })
  await expect(loadPlan(planDir)).rejects.toThrow(regexPattern1)
})

test("refuses cycles", async () => {
  const planDir = await makePlan([
    TASK("0101-a.md", "a", { depends_on: "[b]" }),
    TASK("0102-b.md", "b", { depends_on: "[a]" }),
  ])
  await expect(loadPlan(planDir)).rejects.toThrow(regexPattern5)
})

test("refuses unknown dependencies and duplicate ids", async () => {
  const planDir = await makePlan([TASK("0101-a.md", "a", { depends_on: "[nope]" })])
  await expect(loadPlan(planDir)).rejects.toThrow(regexPattern15)
  const planDir2 = await makePlan([TASK("0101-a.md", "a"), TASK("0102-a.md", "a")])
  await expect(loadPlan(planDir2)).rejects.toThrow(regexPattern8)
})

test("refuses all-gated plans but skips mixed gated tasks", async () => {
  const planDir = await makePlan([
    TASK("0101-a.md", "a", { gated: "true" }),
    TASK("0102-b.md", "b", { gated: "true" }),
  ])
  await expect(loadPlan(planDir)).rejects.toThrow(regexPattern9)
  const planDir2 = await makePlan([
    TASK("0101-a.md", "a", { gated: "true" }),
    TASK("0102-b.md", "b"),
  ])
  const plan = await loadPlan(planDir2)
  expect(plan.tasks.filter((t) => t.gated)).toHaveLength(1)
})

test("refuses filename/frontmatter id mismatch and bad status", async () => {
  const planDir = await makePlan([TASK("0101-a.md", "zzz")])
  await expect(loadPlan(planDir)).rejects.toThrow(regexPattern7)
  const planDir2 = await makePlan([TASK("0101-a.md", "a", { status: "weird" })])
  await expect(loadPlan(planDir2)).rejects.toThrow(regexPattern14)
})

test("done tasks must carry merged_as; missing or doubled Done when refused", async () => {
  const planDir = await makePlan([TASK("0101-a.md", "a", { status: "done", merged_as: '""' })])
  await expect(loadPlan(planDir)).rejects.toThrow(regexPattern10)
  const planDir2 = await makePlan([
    TASK("0101-a.md", "a", { status: "done", merged_as: '"abc123"' }),
  ])
  const plan = await loadPlan(planDir2)
  expect(plan.tasks[0].status).toBe("done")
  const planDir3 = await makePlan([
    {
      name: "0101-a.md",
      frontmatter: TASK("0101-a.md", "a").frontmatter,
      body: "`cargo test -p a` passes\n- **Done when:** also this",
    },
  ])
  await expect(loadPlan(planDir3)).rejects.toThrow(regexPattern12)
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
    const text = "---\nid: a\n---\nbody"
    const next = withFrontmatter(text, { gated: "false" })
    expect(next).toContain("gated: false")
    expect(next).toMatch(regexPattern4)
  })
})

describe("plan-level frontmatter (PLAN.md)", () => {
  const PlanDoc = (frontmatter: string): string => `---\n${frontmatter}\n---\n# scope\n`

  test("reads depends_on and status from PLAN.md frontmatter", async () => {
    const planDir = await makePlan([TASK("0101-a.md", "a")], {
      plan: PlanDoc("objective: build a thing\ndepends_on: [0001-base]\nstatus: completed"),
    })
    const plan = await loadPlan(planDir)
    expect(plan.dependsOn).toEqual(["0001-base"])
    expect(plan.status).toBe("completed")
  })

  test("a plan without PLAN.md frontmatter defaults to todo with no dependencies", async () => {
    const planDir = await makePlan([TASK("0101-a.md", "a")])
    const plan = await loadPlan(planDir)
    expect(plan.dependsOn).toEqual([])
    expect(plan.status).toBe("todo")
  })

  test("refuses a malformed plan status and a non-list depends_on", async () => {
    const badStatus = await makePlan([TASK("0101-a.md", "a")], {
      plan: PlanDoc("status: whenever"),
    })
    await expect(loadPlan(badStatus)).rejects.toThrow(regexPattern13)
    const badDeps = await makePlan([TASK("0101-a.md", "a")], {
      plan: PlanDoc("depends_on: 3"),
    })
    await expect(loadPlan(badDeps)).rejects.toThrow(regexPattern6)
  })
})
