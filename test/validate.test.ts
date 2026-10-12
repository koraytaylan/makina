import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { validatePlan } from "../src/plan.ts"

let dir = ""

afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true })
  dir = ""
})

const BASE_FRONTMATTER = (overrides: Record<string, string> = {}, touches: string[] = ["src/a.rs"]) => {
  const fields: Record<string, string> = {
    id: "a",
    title: '"T"',
    workstream: '"0001"',
    kind: "task",
    "depends_on": "[]",
    gated: "false",
    status: "todo",
    merged_as: '""',
    ...overrides,
  }
  return Object.entries(fields).map(([key, value]) => `${key}: ${value}`).join("\n") + "\ntouches:\n" + touches.map((touch) => `  - ${touch}`).join("\n")
}

const ARCHITECTURE = `# architecture

## Invariants

| id | invariant | guards | enforced at |
|---|---|---|---|
| INV-1 | it works | \`add(\` | tests |

## State

None — nothing.

## Untrusted inputs

None — nothing.
`

const BODY = `# title

**Steps:**
1. step.

- **Done when:** \`cargo test -p a\` passes and proves the module. [INV-1]
`

async function planFixture(tasks: Array<{ name: string; frontmatter: string; body: string }>, layout?: { docs?: string[]; architecture?: string }): Promise<string> {
  dir = join(tmpdir(), `makina-validate-${Math.random().toString(36).slice(2)}`)
  const planDir = join(dir, "docs", "plans", "0001-x")
  await mkdir(join(planDir, "tasks"), { recursive: true })
  for (const doc of layout?.docs ?? ["SCOPE.md", "STATUS.md"]) {
    await writeFile(join(planDir, doc), "# doc\n")
  }
  await writeFile(join(planDir, "ARCHITECTURE.md"), layout?.architecture ?? ARCHITECTURE)
  for (const task of tasks) {
    await writeFile(join(planDir, "tasks", task.name), `---\n${task.frontmatter}\n---\n${task.body}`)
  }
  return planDir
}

describe("plan validation (all issues at once)", () => {
  test("clean plan returns the plan with no issues", async () => {
    const planDir = await planFixture([{ name: "0101-a.md", frontmatter: BASE_FRONTMATTER(), body: BODY }])
    const { plan, issues } = await validatePlan(planDir)
    expect(issues).toEqual([])
    expect(plan?.tasks).toHaveLength(1)
  })

  test("reports every independent fault in one pass", async () => {
    const planDir = await planFixture(
      [
        { name: "0101-a.md", frontmatter: BASE_FRONTMATTER({ status: "weird" }), body: "# t\n\n**Steps:**\n1. s\n" },
        { name: "0102-b.md", frontmatter: BASE_FRONTMATTER(), body: BODY },
      ],
      { docs: [] },
    )
    const { issues } = await validatePlan(planDir)
    expect(issues).toContain("plan is missing SCOPE.md")
    expect(issues).toContain("plan is missing STATUS.md")
    expect(issues.some((issue) => issue.includes("status must be one of"))).toBe(true)
    expect(issues.some((issue) => issue.includes("missing a '- **Done when:**'"))).toBe(true)
    expect(issues.some((issue) => issue.includes("filename id 'b' does not match frontmatter id 'a'"))).toBe(true)
  })

  test("invariant closure: unreferenced and unknown ids", async () => {
    const planDir = await planFixture([{ name: "0101-a.md", frontmatter: BASE_FRONTMATTER(), body: BODY.replace("[INV-1]", "[INV-9]") }])
    const { issues } = await validatePlan(planDir)
    expect(issues).toContain("invariant 'INV-1' is declared but no task's Done when proves it")
    expect(issues.some((issue) => issue.includes("cites 'INV-9' which ARCHITECTURE.md does not declare"))).toBe(true)
  })

  test("more than six numbered steps is too coarse", async () => {
    const steps = Array.from({ length: 8 }, (_, i) => `${i + 1}. step.`).join("\n")
    const { issues } = await validatePlan(
      await planFixture([{ name: "0101-a.md", frontmatter: BASE_FRONTMATTER(), body: `# t\n\n**Steps:**\n${steps}\n\n- **Done when:** \`cargo test -p a\` passes. [INV-1]\n` }]),
    )
    expect(issues.some((issue) => issue.includes("8 numbered steps"))).toBe(true)
  })

  test("two non-chore tasks may not claim the same non-lockfile path", async () => {
    const { issues } = await validatePlan(
      await planFixture([
        { name: "0101-a.md", frontmatter: BASE_FRONTMATTER(), body: BODY },
        { name: "0102-b.md", frontmatter: BASE_FRONTMATTER({ id: "b" }), body: BODY.replace("cargo test -p a", "cargo test -p b") },
      ]),
    )
    expect(issues.some((issue) => issue.includes("'a' and 'b' both claim 'src/a.rs'"))).toBe(true)
  })

  test("chore exemption and lockfile exemption for shared paths", async () => {
    const CHORE = BASE_FRONTMATTER({ kind: "chore", id: "sweep" })
    const LOCK = (id: string) =>
      `id: ${id}\ntitle: "T"\nworkstream: "0001"\nkind: task\ndepends_on: []\ngated: false\ntouches:\n  - Cargo.lock\nstatus: todo\nmerged_as: ""\n`
    const { issues } = await validatePlan(
      await planFixture([
        { name: "0101-a.md", frontmatter: BASE_FRONTMATTER(), body: BODY },
        { name: "0102-sweep.md", frontmatter: CHORE, body: `# t\n\n**Steps:**\n1. s\n\n- **Done when:** the sweep is done. [INV-1]\n` },
        { name: "0103-l1.md", frontmatter: LOCK("l1"), body: `# t\n\n**Steps:**\n1. s\n\n- **Done when:** lockfile updated. [INV-1]\n` },
        { name: "0104-l2.md", frontmatter: LOCK("l2"), body: `# t\n\n**Steps:**\n1. s\n\n- **Done when:** lockfile updated again. [INV-1]\n` },
      ]),
    )
    expect(issues).toEqual([])
  })

  test("construction tasks may not claim whole-tree globs", async () => {
    const GLOB = BASE_FRONTMATTER({}, ["crates/**"])
    const { issues } = await validatePlan(
      await planFixture([{ name: "0101-a.md", frontmatter: GLOB, body: BODY }]),
    )
    expect(issues.some((issue) => issue.includes("has not been cut finely enough"))).toBe(true)
  })

  test("a Done when naming two package proofs is two tasks", async () => {
    const { issues } = await validatePlan(
      await planFixture([
        {
          name: "0101-a.md",
          frontmatter: BASE_FRONTMATTER(),
          body: `# t\n\n**Steps:**\n1. s\n\n- **Done when:** \`cargo test -p a\` and \`cargo test -p b\` both pass. [INV-1]\n`,
        },
      ]),
    )
    expect(issues.some((issue) => issue.includes("two independently runnable package proofs"))).toBe(true)
  })
})