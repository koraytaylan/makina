import { afterEach, describe, expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadPlan, validatePlan } from "../src/plan.ts"
import { removeFixtures } from "./execution.ts"
import { packetFrontmatter } from "./planFixture.ts"
import { BODY, planFixture, validateScratchDirectories } from "./validateFixture.ts"

afterEach(() => removeFixtures(validateScratchDirectories.splice(0)))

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
