import { afterEach, describe, expect, test } from "bun:test"
import { loadPlan, validatePlan } from "../src/plan.ts"
import { removeFixtures } from "./execution.ts"
import { packetFrontmatter } from "./planFixture.ts"
import { BODY, planFixture, validateScratchDirectories } from "./validateFixture.ts"

afterEach(() => removeFixtures(validateScratchDirectories.splice(0)))

const ISSUE_TAIL =
  "OpenCode or Claude Code loads settings, programs or code from it, so no factory role changes it; a person makes that change"

/** The one issue a pending task's touch gets when it names host configuration. */
const issueOf = (touch: string, name: string) =>
  `task 'a' touch '${touch}' is host configuration (${name}): ${ISSUE_TAIL}`

const planWith = (overrides: Record<string, string>, touch: string) =>
  planFixture([
    { name: "0101-a.md", frontmatter: packetFrontmatter(overrides, [touch]), body: BODY },
  ])

describe("a plan gives no task host configuration to change", () => {
  test("authoring validation reports a task touch of host configuration, exactly", async () => {
    const { issues } = await validatePlan(await planWith({}, ".claude/settings.json"))
    expect(issues.filter((issue) => issue.includes("host configuration"))).toEqual([
      issueOf(".claude/settings.json", ".claude"),
    ])
  })

  test("a chore is held to the same rule", async () => {
    const { issues } = await validatePlan(await planWith({ kind: "chore" }, "opencode.json"))
    expect(issues.filter((issue) => issue.includes("host configuration"))).toEqual([
      issueOf("opencode.json", "opencode.json"),
    ])
  })

  test("a task already done reports nothing", async () => {
    const { issues } = await validatePlan(
      await planWith({ status: "done" }, ".claude/settings.json"),
    )
    expect(issues.filter((issue) => issue.includes("host configuration"))).toEqual([])
  })

  test("structural loading still loads the plan", async () => {
    const plan = await loadPlan(await planWith({}, ".claude/settings.json"))
    expect(plan.tasks).toHaveLength(1)
  })

  test("an instruction document is no host configuration", async () => {
    const { issues } = await validatePlan(await planWith({}, "AGENTS.md"))
    expect(issues.filter((issue) => issue.includes("host configuration"))).toEqual([])
  })
})
