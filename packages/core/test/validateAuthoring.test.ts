import { afterEach, describe, expect, test } from "bun:test"
import { loadPlan, validatePlan } from "../src/plan.ts"
import { removeFixtures } from "./execution.ts"
import { packetFrontmatter } from "./planFixture.ts"
import { BODY, planFixture, validateScratchDirectories } from "./validateFixture.ts"

afterEach(() => removeFixtures(validateScratchDirectories.splice(0)))

describe("grain reads the Steps section", () => {
  const notes = Array.from({ length: 8 }, (_, i) => `${i + 1}. note.`).join("\n")

  test("numbered notes outside Steps are not steps", async () => {
    const body = `# t\n\n${notes}\n\n**Steps:**\n1. step.\n\n- **Done when:** \`cargo test -p a\` passes. [INV-1]\n\n## Notes\n\n${notes}\n`
    const planDir = await planFixture([
      { name: "0101-a.md", frontmatter: packetFrontmatter(), body },
    ])
    expect((await validatePlan(planDir)).issues).toEqual([])
  })

  test("the step limit is named from its constant", async () => {
    const body = `# t\n\n**Steps:**\n${notes}\n\n- **Done when:** \`cargo test -p a\` passes. [INV-1]\n`
    const planDir = await planFixture([
      { name: "0101-a.md", frontmatter: packetFrontmatter(), body },
    ])
    expect((await validatePlan(planDir)).issues).toEqual([
      "task 'a' has 8 numbered steps — more than 6 is too coarse; split it",
    ])
  })

  test("prose mentioning **Steps:** is not a Steps section", async () => {
    const body =
      "# t\n\nWrite the **Steps:** later.\n\n- **Done when:** `cargo test -p a` passes. [INV-1]\n"
    const planDir = await planFixture([
      { name: "0101-a.md", frontmatter: packetFrontmatter(), body },
    ])
    expect((await validatePlan(planDir)).issues).toContain(
      "0101-a.md: missing ordered '**Steps:**'",
    )
  })
})

test.each([
  "`bun test test/a.test.ts` and `bun test test/b.test.ts` pass",
  "`go test ./a` and `go test ./b` pass",
  "`pnpm --filter a test` and `pnpm --filter b test` pass",
  "`pytest tests/a.py` and `pytest tests/b.py` pass",
])("compound package proofs are toolchain-neutral: %s", async (doneWhen) => {
  const body = `# t\n\n**Steps:**\n1. s\n\n- **Done when:** ${doneWhen}. [INV-1]\n`
  const planDir = await planFixture([{ name: "0101-a.md", frontmatter: packetFrontmatter(), body }])
  expect((await validatePlan(planDir)).issues.join(" ")).toContain(
    "two independently runnable package proofs",
  )
  expect((await loadPlan(planDir)).tasks).toHaveLength(1)
})

test("authoring refuses the task id reserved for the integration checkout", async () => {
  const planDir = await planFixture([
    { name: "0101-plan.md", frontmatter: packetFrontmatter({ id: "plan" }), body: BODY },
  ])
  const { plan, issues } = await validatePlan(planDir)
  expect(plan).toBeUndefined()
  expect(
    issues.some((issue) =>
      issue.includes("task id 'plan' is reserved for the run's integration checkout"),
    ),
  ).toBe(true)
  // Structural loading keeps the older contract readable for repair; the factory still refuses it.
  const structural = await validatePlan(planDir, { authoring: false })
  expect(structural.issues).toEqual([])
  expect(structural.plan?.tasks.map((task) => task.id)).toEqual(["plan"])
})

test("a Steps section with only bulleted steps is unordered when authoring, loadable structurally", async () => {
  const body =
    "# t\n\n**Steps:**\n- do it\n\n- **Done when:** `cargo test -p a` passes and proves the module. [INV-1]\n"
  const planDir = await planFixture([{ name: "0101-a.md", frontmatter: packetFrontmatter(), body }])
  const { plan, issues } = await validatePlan(planDir)
  expect(plan).toBeUndefined()
  expect(issues).toContain("0101-a.md: missing ordered '**Steps:**'")
  // Approved older plans with bulleted Steps stay loadable and repairable.
  const structural = await validatePlan(planDir, { authoring: false })
  expect(structural.issues).toEqual([])
  expect(structural.plan?.tasks).toHaveLength(1)
})

describe("mis-cased packets and authored gated tasks", () => {
  test("a mis-cased .MD packet fails validation instead of being silently dropped", async () => {
    const planDir = await planFixture([
      { name: "0101-a.md", frontmatter: packetFrontmatter(), body: BODY },
      { name: "0102-b.MD", frontmatter: packetFrontmatter({ id: "b" }, ["src/b.rs"]), body: BODY },
    ])
    const results = await Promise.all(
      [true, false].map((authoring) => validatePlan(planDir, { authoring })),
    )
    for (const { plan, issues } of results) {
      expect(plan).toBeUndefined()
      expect(issues).toContain("0102-b.MD: task filename must be WWSS-task-id.md")
    }
  })

  test("a gated task beside a normal one is refused when authoring but loads structurally", async () => {
    const planDir = await planFixture([
      { name: "0101-a.md", frontmatter: packetFrontmatter(), body: BODY },
      {
        name: "0102-b.md",
        frontmatter: packetFrontmatter({ id: "b", gated: "true" }, ["src/b.rs"]),
        body: BODY,
      },
    ])
    const { plan, issues } = await validatePlan(planDir)
    expect(plan).toBeUndefined()
    expect(issues).toHaveLength(1)
    expect(issues[0]).toStartWith("task 'b' sets gated: true — authored plans may contain only")
    expect((await loadPlan(planDir)).tasks.map((task) => task.gated)).toEqual([false, true])
  })
})
