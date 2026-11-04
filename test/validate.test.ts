import { describe, expect, test } from "bun:test"
import { symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { DEPENDS_ON_KEY } from "../src/externalKeys.ts"
import { loadPlan, validatePlan } from "../src/plan.ts"
import { scratchDirectories } from "./execution.ts"
import {
  type PacketFile,
  packetBody,
  packetFrontmatter,
  writePlanDirectory,
} from "./planFixture.ts"

const scratch = scratchDirectories("makina-validate-")

const BODY = packetBody()

async function planFixture(
  tasks: readonly PacketFile[],
  layout?: { docs?: string[]; architecture?: string },
): Promise<string> {
  const planDir = join(await scratch(), "docs", "plans", "0001-x")
  await writePlanDirectory(planDir, tasks, layout)
  return planDir
}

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
  const Lock = (id: string) => packetFrontmatter({ id }, ["Cargo.lock"])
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
        frontmatter: Lock("l1"),
        body: packetBody("lockfile updated. [INV-1]"),
      },
      {
        name: "0104-l2.md",
        frontmatter: Lock("l2"),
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

describe("touch claims are compared canonically at authoring time", () => {
  const unordered = (left: string, right: string) =>
    planFixture([
      { name: "0101-a.md", frontmatter: packetFrontmatter({}, [left]), body: BODY },
      {
        name: "0102-b.md",
        frontmatter: packetFrontmatter({ id: "b" }, [right]),
        body: BODY.replace("cargo test -p a", "cargo test -p b"),
      },
    ])

  test.each([
    ["src/a.rs", "./src/a.rs", "both claim"],
    ["src/a.rs", "src//a.rs", "both claim"],
    ["src/a.rs", "src/./a.rs", "both claim"],
    ["src/a.rs/", "src/a.rs", "both claim"],
    ["src/", "src/a.rs", "overlapping paths 'src/' and 'src/a.rs'"],
    ["src/*.rs", "src/a.rs", "overlapping paths"],
    ["src/a.rs", "src/*", "overlapping paths"],
    ["src/*", "src/nested/a.rs", "overlapping paths"],
    ["src/**/*.rs", "src/x/*.rs", "overlapping paths"],
  ])("'%s' and '%s' conflict", async (left, right, message) => {
    const { issues } = await validatePlan(await unordered(left, right))
    expect(issues.some((issue) => issue.includes("'a' and 'b'") && issue.includes(message))).toBe(
      true,
    )
  })

  test.each([
    ["src/a.rs", "src/ab.rs"],
    ["src/a", "src/ab/c.rs"],
    ["Cargo.lock", "./Cargo.lock"],
  ])("'%s' and '%s' do not conflict", async (left, right) => {
    expect((await validatePlan(await unordered(left, right))).issues).toEqual([])
  })

  test("sibling globs never overlap; their only authoring issue is that a glob is not one exact file", async () => {
    const { issues } = await validatePlan(await unordered("src/*.rs", "src/*.ts"))
    expect(issues.filter((issue) => issue.includes("overlapping"))).toEqual([])
    expect(issues.filter((issue) => issue.includes("is not one exact file"))).toHaveLength(2)
  })

  test("structural loading keeps the historical exact comparison", async () => {
    const plan = await loadPlan(await unordered("src/", "src/a.rs"))
    expect(plan.tasks).toHaveLength(2)
  })
})

test.each(["**", "*", "./", "**/a.rs"])(
  "construction tasks may not claim the whole repository: %s",
  async (touch) => {
    const planDir = await planFixture([
      // Quoted: a bare `*` would start a YAML alias.
      {
        name: "0101-a.md",
        frontmatter: packetFrontmatter({}, [JSON.stringify(touch)]),
        body: BODY,
      },
    ])
    expect((await validatePlan(planDir)).issues.join(" ")).toContain(
      "has not been cut finely enough",
    )
  },
)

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

describe("authored PLAN.md must state its objective", () => {
  test("a PLAN.md without frontmatter is refused when authoring but loads structurally", async () => {
    const planDir = await planFixture([
      { name: "0101-a.md", frontmatter: packetFrontmatter(), body: BODY },
    ])
    await writeFile(join(planDir, "PLAN.md"), "# Plan\n")
    const { plan, issues } = await validatePlan(planDir)
    expect(plan).toBeUndefined()
    expect(issues).toEqual(["PLAN.md: missing YAML frontmatter"])
    expect((await loadPlan(planDir)).status).toBe("todo")
  })

  test.each([
    ["a missing objective", "status: todo"],
    ["a blank objective", 'objective: "   "'],
    ["a non-string objective", "objective: 3"],
  ])("%s is refused when authoring but loads structurally", async (_label, frontmatter) => {
    const planDir = await planFixture([
      { name: "0101-a.md", frontmatter: packetFrontmatter(), body: BODY },
    ])
    await writeFile(
      join(planDir, "PLAN.md"),
      `---\ntoolchains: [git]\n${frontmatter}\n---\n# Plan\n`,
    )
    const { plan, issues } = await validatePlan(planDir)
    expect(plan).toBeUndefined()
    expect(issues).toEqual(["PLAN.md: objective must be a non-empty string"])
    expect((await loadPlan(planDir)).tasks).toHaveLength(1)
  })
})

describe("authored PLAN.md must declare its toolchains", () => {
  test("a PLAN.md without toolchains is refused when authoring but loads structurally", async () => {
    const planDir = await planFixture([
      { name: "0101-a.md", frontmatter: packetFrontmatter(), body: BODY },
    ])
    await writeFile(join(planDir, "PLAN.md"), "---\nobjective: Prove a\n---\n# Plan\n")
    const { plan, issues } = await validatePlan(planDir)
    expect(plan).toBeUndefined()
    expect(issues).toHaveLength(1)
    expect(issues[0]).toStartWith("PLAN.md: toolchains must list every program")
    expect((await loadPlan(planDir)).toolchains).toBeUndefined()
  })

  test("a declared list loads onto the plan, and a malformed one is refused even structurally", async () => {
    const planDir = await planFixture([
      { name: "0101-a.md", frontmatter: packetFrontmatter(), body: BODY },
    ])
    await writeFile(
      join(planDir, "PLAN.md"),
      "---\ntoolchains: [cargo, git]\nobjective: Prove a\n---\n",
    )
    expect((await validatePlan(planDir)).plan?.toolchains).toEqual(["cargo", "git"])
    await writeFile(join(planDir, "PLAN.md"), "---\ntoolchains: cargo\nobjective: Prove a\n---\n")
    expect((await validatePlan(planDir)).issues).toContain(
      "PLAN.md: toolchains must be a list of program names (cargo, git, node, ...)",
    )
  })
})
