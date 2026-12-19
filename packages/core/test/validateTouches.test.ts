import { afterEach, describe, expect, test } from "bun:test"
import { loadPlan, validatePlan } from "../src/plan.ts"
import { validateTouchClaims } from "../src/planTaskGraph.ts"
import { removeFixtures } from "./execution.ts"
import { packetFrontmatter } from "./planFixture.ts"
import { BODY, planFixture, validateScratchDirectories } from "./validateFixture.ts"

afterEach(() => removeFixtures(validateScratchDirectories.splice(0)))

const unordered = (left: string, right: string) =>
  planFixture([
    { name: "0101-a.md", frontmatter: packetFrontmatter({}, [left]), body: BODY },
    {
      name: "0102-b.md",
      frontmatter: packetFrontmatter({ id: "b" }, [right]),
      body: BODY.replace("cargo test -p a", "cargo test -p b"),
    },
  ])

test("disjoint tasks read claims once and never walk the dependency graph", async () => {
  const [template] = (await loadPlan(await unordered("src/a.rs", "src/b.rs"))).tasks
  const count = 100
  let reads = 0
  let walks = 0
  const tasks = Array.from({ length: count }, (_, index) => ({
    ...template,
    id: String(index),
    get touches() {
      reads += 1
      return [`src/file${index}.rs`]
    },
    get dependsOn() {
      walks += 1
      return []
    },
  }))
  for (const authoring of [false, true]) {
    reads = 0
    expect(validateTouchClaims(tasks, authoring)).toEqual([])
    expect(reads).toBe(count)
    expect(walks).toBe(0)
  }
})

test("reports the first conflicting touch in packet order and all pairs in plan order", async () => {
  const [template] = (await loadPlan(await unordered("src/a.rs", "src/b.rs"))).tasks
  const tasks = [["lib/a", "src/b"], ["src", "lib"], ["./lib/a"], ["."]].map((touches, index) => ({
    ...template,
    id: String(index),
    touches,
  }))
  expect(validateTouchClaims(tasks, true).map((issue) => issue.split(" — ")[0])).toEqual([
    "tasks '0' and '1' claim overlapping paths 'lib/a' and 'lib'",
    "tasks '0' and '2' both claim 'lib/a'",
    "tasks '0' and '3' claim overlapping paths 'lib/a' and '.'",
    "tasks '1' and '2' claim overlapping paths 'lib' and './lib/a'",
    "tasks '1' and '3' claim overlapping paths 'src' and '.'",
    "tasks '2' and '3' claim overlapping paths './lib/a' and '.'",
  ])
})

describe("touch claims are compared canonically at authoring time", () => {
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
