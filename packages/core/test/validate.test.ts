import { afterEach, expect, test } from "bun:test"
import { symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { DEPENDS_ON_KEY } from "../src/externalKeys.ts"
import { validatePlan } from "../src/plan.ts"
import { removeFixtures } from "./execution.ts"
import { packetBody, packetFrontmatter } from "./planFixture.ts"
import { BODY, planFixture, validateScratchDirectories } from "./validateFixture.ts"

afterEach(() => removeFixtures(validateScratchDirectories.splice(0)))

test("clean plan returns the plan with no issues", async () => {
  const planDir = await planFixture([
    { name: "0101-a.md", frontmatter: packetFrontmatter(), body: BODY },
  ])
  const { plan, issues } = await validatePlan(planDir)
  expect(issues).toEqual([])
  expect(plan?.tasks).toHaveLength(1)
})

test("reports every independent fault in one pass", async () => {
  const planDir = await planFixture(
    [
      {
        name: "0101-a.md",
        frontmatter: packetFrontmatter({ status: "weird" }),
        body: "# t\n\n**Steps:**\n1. s\n",
      },
      { name: "0102-b.md", frontmatter: packetFrontmatter(), body: BODY },
    ],
    { docs: [] },
  )
  const { issues } = await validatePlan(planDir)
  expect(issues).toContain("plan is missing PLAN.md")
  expect(issues).toContain("plan is missing STATUS.md")
  expect(issues.some((issue) => issue.includes("status must be one of"))).toBe(true)
  expect(issues.some((issue) => issue.includes("missing a '- **Done when:**'"))).toBe(true)
  expect(
    issues.some((issue) => issue.includes("filename id 'b' does not match frontmatter id 'a'")),
  ).toBe(true)
})

test("an unquoted workstream read as a number gets a quoting hint, never a padded value", async () => {
  const { issues } = await validatePlan(
    await planFixture([
      { name: "0101-a.md", frontmatter: packetFrontmatter({ workstream: "0100" }), body: BODY },
      {
        name: "0102-b.md",
        frontmatter: packetFrontmatter({ id: "b", workstream: '"01"' }),
        body: BODY,
      },
    ]),
  )
  expect(issues).toContain(
    '0101-a.md: frontmatter workstream must be a quoted four-digit string such as "0100" (YAML read it as a number)',
  )
  expect(issues).toContain(
    '0102-b.md: frontmatter needs a four-digit workstream string such as "0100"',
  )
})

test("invariant closure: unreferenced and unknown ids", async () => {
  const planDir = await planFixture([
    {
      name: "0101-a.md",
      frontmatter: packetFrontmatter(),
      body: BODY.replace("[INV-1]", "[INV-9]"),
    },
  ])
  const { issues } = await validatePlan(planDir)
  expect(issues).toContain("invariant 'INV-1' is declared but no task's Done when proves it")
  expect(
    issues.some((issue) => issue.includes("cites 'INV-9' which ARCHITECTURE.md does not declare")),
  ).toBe(true)
})

test("more than six numbered steps is too coarse", async () => {
  const steps = Array.from({ length: 8 }, (_, i) => `${i + 1}. step.`).join("\n")
  const { issues } = await validatePlan(
    await planFixture([
      {
        name: "0101-a.md",
        frontmatter: packetFrontmatter(),
        body: `# t\n\n**Steps:**\n${steps}\n\n- **Done when:** \`cargo test -p a\` passes. [INV-1]\n`,
      },
    ]),
  )
  expect(issues.some((issue) => issue.includes("8 numbered steps"))).toBe(true)
})

test("two non-chore tasks may not claim the same non-lockfile path", async () => {
  const { issues } = await validatePlan(
    await planFixture([
      { name: "0101-a.md", frontmatter: packetFrontmatter(), body: BODY },
      {
        name: "0102-b.md",
        frontmatter: packetFrontmatter({ id: "b" }),
        body: BODY.replace("cargo test -p a", "cargo test -p b"),
      },
    ]),
  )
  expect(issues.some((issue) => issue.includes("'a' and 'b' both claim 'src/a.rs'"))).toBe(true)
})

test("chore exemption and lockfile exemption for shared paths", async () => {
  const Chore = packetFrontmatter({ kind: "chore", id: "sweep" })
  const lockFrontmatter = (id: string) => packetFrontmatter({ id }, ["Cargo.lock"])
  const { issues } = await validatePlan(
    await planFixture([
      { name: "0101-a.md", frontmatter: packetFrontmatter(), body: BODY },
      {
        name: "0102-sweep.md",
        frontmatter: Chore,
        body: packetBody("the sweep is done. [INV-1]"),
      },
      {
        name: "0103-l1.md",
        frontmatter: lockFrontmatter("l1"),
        body: packetBody("lockfile updated. [INV-1]"),
      },
      {
        name: "0104-l2.md",
        frontmatter: lockFrontmatter("l2"),
        body: packetBody("lockfile updated again. [INV-1]"),
      },
    ]),
  )
  expect(issues).toEqual([])
})

test("construction tasks may not claim whole-tree globs", async () => {
  const Glob = packetFrontmatter({}, ["crates/**"])
  const { issues } = await validatePlan(
    await planFixture([{ name: "0101-a.md", frontmatter: Glob, body: BODY }]),
  )
  expect(issues.some((issue) => issue.includes("has not been cut finely enough"))).toBe(true)
})

test("a Done when naming two package proofs is two tasks", async () => {
  const { issues } = await validatePlan(
    await planFixture([
      {
        name: "0101-a.md",
        frontmatter: packetFrontmatter(),
        body: "# t\n\n**Steps:**\n1. s\n\n- **Done when:** `cargo test -p a` and `cargo test -p b` both pass. [INV-1]\n",
      },
    ]),
  )
  expect(issues.some((issue) => issue.includes("two independently runnable package proofs"))).toBe(
    true,
  )
})

test.each(["null", "[]", "a scalar"])("non-mapping YAML reports issues: %s", async (yaml) => {
  const planDir = await planFixture([{ name: "0101-a.md", frontmatter: yaml, body: BODY }])
  await writeFile(join(planDir, "PLAN.md"), `---\n${yaml}\n---\n# Plan\n`)
  const { plan, issues } = await validatePlan(planDir)
  expect(plan).toBeUndefined()
  expect(issues.filter((issue) => issue.includes("mapping"))).toHaveLength(2)
})

test.each(["../outside.ts", "/outside.ts", "src/../../outside.ts"])(
  "touches must remain repository-relative: %s",
  async (path) => {
    const planDir = await planFixture([
      { name: "0101-a.md", frontmatter: packetFrontmatter({}, [path]), body: BODY },
    ])
    expect((await validatePlan(planDir)).issues.join(" ")).toContain("repository-relative")
  },
)

test.each(["../outside", "0001-x", "0002-a, 0002-a"])(
  "unsafe, self, and duplicate plan dependencies are refused: %s",
  async (dependencies) => {
    const planDir = await planFixture([
      { name: "0101-a.md", frontmatter: packetFrontmatter(), body: BODY },
    ])
    await writeFile(
      join(planDir, "PLAN.md"),
      `---\ntoolchains: [bun, git]\nobjective: x\ndepends_on: [${dependencies}]\n---\n`,
    )
    expect((await validatePlan(planDir)).plan).toBeUndefined()
  },
)

test("an invariant mentioned only in the steps is not proven", async () => {
  const planDir = await planFixture([
    {
      name: "0101-a.md",
      frontmatter: packetFrontmatter(),
      body: BODY.replace("1. step.", "1. Implement INV-1.").replace(" [INV-1]", ""),
    },
  ])
  expect((await validatePlan(planDir)).issues.join(" ")).toContain("no task's Done when proves")
})

test("empty architecture declarations and unfinished gated dependencies are refused", async () => {
  const planDir = await planFixture(
    [
      { name: "0101-a.md", frontmatter: packetFrontmatter({ gated: "true" }), body: BODY },
      {
        name: "0102-b.md",
        frontmatter: packetFrontmatter({ id: "b", [DEPENDS_ON_KEY]: "[a]" }, ["src/b.rs"]),
        body: BODY,
      },
    ],
    { architecture: "" },
  )
  const { issues } = await validatePlan(planDir)
  expect(issues.join(" ")).toContain("unfinished gated task")
  expect(issues.join(" ")).toContain("missing the '## Invariants'")
})

test("symlinks anywhere in a draft are refused before publication", async () => {
  const planDir = await planFixture([
    { name: "0101-a.md", frontmatter: packetFrontmatter(), body: BODY },
  ])
  await symlink(join(planDir, "PLAN.md"), join(planDir, "extra.md"))
  expect((await validatePlan(planDir)).issues.join(" ")).toContain("symlink")
})
