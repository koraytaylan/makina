/** `validate_plan` is exactly as strict as approval: every static refusal approval gives an authored plan, at any progress. */
import { afterEach, expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadFactoryConfig } from "@makina/core/config.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { validatePlan } from "@makina/core/plan.ts"
import { initialPlanningIssues } from "@makina/core/planningValidation.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import {
  execution,
  TASK,
  type ValidateFixture,
  validateToolFixture,
  writePlan,
} from "./pluginValidateFixture.ts"

const scratch = scratchDirectories("makina-plugin-validate-approval-")

/** Unload hook of the plugin instance the latest {@link fixture} set up. */
let dispose: (() => Promise<void>) | undefined

afterEach(async () => {
  await dispose?.()
  dispose = undefined
})

/** A fresh `validate_plan` fixture, unloaded after the test. */
async function fixture(): Promise<ValidateFixture> {
  const loaded = await validateToolFixture(scratch)
  ;({ dispose } = loaded)
  return loaded
}

/** Replace `from` with `to` in a plan file, failing when the fixture no longer holds `from`. */
async function editPlanFile(path: string, from: string, to: string): Promise<void> {
  const text = await readFile(path, "utf8")
  if (!text.includes(from)) {
    throw new Error(`${path} does not hold ${from}`)
  }
  await writeFile(
    path,
    text.replace(from, () => to),
  )
}

/** What the tool and approval say of one committed plan. */
interface Judgements {
  /** Whether the tool found the plan structurally valid. */
  structural: boolean
  readiness: { ok: boolean; issues: string[]; scope: string }
  /** Every issue approval refuses the plan with. */
  approval: string[]
}

/** The tool's judgement of a committed plan, beside the issues approval refuses that plan with. */
async function judgements(loaded: ValidateFixture, slug: string): Promise<Judgements> {
  const { tool, root, sessionLocations } = loaded
  await commitAll(root, "chore: plan fixture")
  sessionLocations["plan-author"] = root
  const result = JSON.parse(
    (await tool.execute({ path: `docs/plans/${slug}`, root }, execution("plan-author"))).content,
  ) as { ok: boolean; readiness: { ok: boolean; issues: string[]; scope: string } }
  const { plan } = await validatePlan(join(root, "docs", "plans", slug))
  if (!plan) {
    throw new Error(`fixture plan ${slug} is not structurally valid`)
  }
  const approval = await initialPlanningIssues(plan, await loadFactoryConfig(root), root)
  return { structural: result.ok, readiness: result.readiness, approval }
}

const PREFLIGHT_LINE = `preflight_checks: [{"name":"baseline","command":"git diff --check","scope":"integration"}]\n`
const PLAN_CHECKS_LINE = `checks: [{"name":"integration","command":"git diff --check","scope":"integration"}]\n`
const TASK_CHECKS_LINE = `checks: [{"name":"focused","command":"git diff --check","scope":"task"}]\n`
const FEASIBILITY_ROW = "| a | Task packet | git diff | baseline |\n"

test.each([
  {
    missing: "baseline preflight checks",
    file: "PLAN.md",
    from: PREFLIGHT_LINE,
    to: "",
    issue: "must declare baseline-only preflight_checks",
  },
  {
    missing: "a pending task's Feasibility row",
    file: "ARCHITECTURE.md",
    from: FEASIBILITY_ROW,
    to: "",
    issue: "ARCHITECTURE.md ## Feasibility must cover task 'a' exactly once",
  },
  {
    missing: "the plan's integration checks",
    file: "PLAN.md",
    from: PLAN_CHECKS_LINE,
    to: "",
    issue: "PLAN.md must declare integration checks in frontmatter",
  },
  {
    missing: "a task's own checks",
    file: "tasks/0101-a.md",
    from: TASK_CHECKS_LINE,
    to: "",
    issue: "task 'a' must declare approved lightweight checks",
  },
  {
    missing: "a declared toolchain on the login PATH",
    file: "PLAN.md",
    from: "toolchains: [git]",
    to: "toolchains: [git, makina-absent-toolchain]",
    issue: "makina-absent-toolchain",
  },
])(
  "validate_plan refuses a plan without $missing with the issue approval gives",
  async ({ file, from, to, issue }) => {
    const loaded = await fixture()
    const slug = "0005-approval"
    await writePlan(loaded.root, slug)
    await editPlanFile(join(loaded.root, "docs", "plans", slug, file), from, to)
    const { structural, readiness, approval } = await judgements(loaded, slug)
    expect(structural).toBe(true)
    expect(readiness.ok).toBe(false)
    expect(readiness.issues.join("\n")).toContain(issue)
    expect(readiness.issues).toEqual(approval)
  },
)

test("validate_plan finds no issue in an approved plan whose first task has landed", async () => {
  const loaded = await fixture()
  const { root } = loaded
  const slug = "0006-running"
  const planDir = join(root, "docs", "plans", slug)
  await writePlan(root, slug)
  await commitAll(root, "chore: approved plan")
  const landing = await revParse(root, "HEAD")
  const landed = TASK.replace("id: a", "id: z")
    .replace('title: "A"', 'title: "Z"')
    .replace("src/a.ts", "src/z.ts")
    .replace("status: todo", "status: done")
    .replace('merged_as: ""', `merged_as: "${landing}"`)
    .replace("# A", "# Z")
  await writeFile(join(planDir, "tasks", "0102-z.md"), landed)
  await editPlanFile(join(planDir, "PLAN.md"), "status: todo", "status: in_progress")
  await editPlanFile(
    join(planDir, "PLAN.md"),
    "execution_checks: [",
    `execution_checks: [${JSON.stringify({
      name: "integration-route",
      tasks: ["$integration"],
      role: "architect",
      operations: ["edit"],
      command: "git diff --check",
    })},`,
  )
  await editPlanFile(join(planDir, "STATUS.md"), "status: todo", "status: in_progress")
  const { structural, readiness, approval } = await judgements(loaded, slug)
  expect(structural).toBe(true)
  expect(readiness).toEqual({ ok: true, issues: [], scope: "approval" })
  // Only the new-plan state checks, which the tool leaves out, refuse it as a new plan.
  expect(approval).toEqual([
    `new plan ${slug} must have todo tasks and no landing evidence`,
    `new plan ${slug} STATUS.md must declare status: todo`,
  ])
})
