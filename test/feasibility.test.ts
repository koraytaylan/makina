import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { saveCheckpoint, slugDir } from "../src/checkpoint.ts"
import { parseFactoryConfig } from "../src/config.ts"
import { feasibilityIssue, runPlanPreflight, verifyRepairFeasibility } from "../src/feasibility.ts"
import { gitOk } from "../src/git.ts"
import { loadPlan } from "../src/plan.ts"
import { verifyFactoryRunRecovery } from "../src/recover.ts"
import { RepairDriver } from "../src/repairDriver.ts"
import { repairSessionHarness } from "./repairHarness.ts"

const roots: string[] = []
const SLUG = "0004-target"
const signal = () => new AbortController().signal
const models = {
  architect: "test/architect",
  reviewer: "test/architect",
  orchestrator: "test/main",
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function fixture(command = "git diff --check") {
  const root = await mkdtemp(join(tmpdir(), "makina-feasibility-"))
  roots.push(root)
  const path = join(root, "docs/plans", SLUG)
  await mkdir(join(path, "tasks"), { recursive: true })
  await mkdir(join(root, ".makina"))
  await writeFile(join(root, ".gitignore"), ".makina/\n")
  await writeFile(join(root, ".makina/factory.toml"), 'base_branch="main"\n')
  await writeFile(
    join(path, "PLAN.md"),
    `---\nobjective: Prove task\nstatus: todo\npreflight_checks: [{name: budget, command: ${JSON.stringify(command)}}]\nchecks: [{name: group, command: "git diff --check"}]\n---\n# Scope\n`,
  )
  await writeFile(join(path, "STATUS.md"), "---\nstatus: todo\n---\nPending\n")
  await writeFile(
    join(path, "ARCHITECTURE.md"),
    "# Architecture\n\n## Invariants\n\nNone — no shared invariants.\n\n## Feasibility\n\n| task | constraints and sources | compatibility witness | preflight check |\n|---|---|---|---|\n| proof | Preserved sidebar 28 and padding 3 | Detail width is terminal minus sidebar minus padding | budget |\n\n## State\n\nNone — no state.\n\n## Untrusted inputs\n\nNone — no input.\n",
  )
  await writeFile(
    join(path, "tasks/0101-proof.md"),
    "---\nid: proof\ntitle: Prove task\nworkstream: '0100'\nkind: task\ndepends_on: []\ngated: false\ntouches: [src/proof.ts]\nstatus: todo\nmerged_as: ''\nchecks: [{name: focused, command: 'test -f src/proof.ts'}]\n---\n# Proof\n\n**Steps:**\n1. Implement the task and its focused proof.\n\n- **Done when:** `test -f src/proof.ts` succeeds.\n",
  )
  await gitOk(root, ["init", "-q", "-b", "main"])
  await gitOk(root, ["config", "user.name", "Test"])
  await gitOk(root, ["config", "user.email", "test@example.invalid"])
  await gitOk(root, ["add", "."])
  await gitOk(root, ["commit", "-qm", "test: feasibility fixture"])
  return { root, plan: await loadPlan(path) }
}

test("feasibility requires a unique source/witness/check row for every runnable task", async () => {
  const { plan } = await fixture()
  expect(feasibilityIssue(plan)).toBeUndefined()
  expect(
    feasibilityIssue({
      ...plan,
      tasks: [{ ...plan.tasks[0], id: "task" }],
      architecture: plan.architecture.replace("| proof |", "| task |"),
    }),
  ).toBeUndefined()
  expect(
    feasibilityIssue({
      ...plan,
      architecture: plan.architecture.replace(
        "Preserved sidebar 28 and padding 3",
        "Source union A \\| B, sidebar 28",
      ),
    }),
  ).toBeUndefined()
  expect(feasibilityIssue({ ...plan, preflightChecks: undefined })).toContain("preflight_checks")
  expect(
    feasibilityIssue({
      ...plan,
      architecture: plan.architecture.replace("| proof |", "| other |"),
    }),
  ).toContain("cover task 'proof'")
  expect(
    feasibilityIssue({
      ...plan,
      architecture: plan.architecture.replace("| budget |", "| absent |"),
    }),
  ).toContain("unavailable preflight check")
  expect(
    feasibilityIssue({ ...plan, tasks: [...plan.tasks, { ...plan.tasks[0], id: "unstarted" }] }),
  ).toContain("unstarted")
})

test("a source-backed impossible width budget fails execution, not just document review", async () => {
  const { root, plan } = await fixture("test 24 -ge 31")
  await expect(runPlanPreflight(plan, root, () => undefined)).rejects.toThrow(
    "Plan feasibility failed",
  )
  expect(await gitOk(root, ["status", "--porcelain"])).toBe("")
})

test("preflight refuses checkout mutation, cancellation and dirty inputs", async () => {
  const { root, plan } = await fixture("touch unexpected.txt")
  await expect(runPlanPreflight(plan, root, () => undefined)).rejects.toThrow(
    "changed the checkout",
  )
  await expect(runPlanPreflight(plan, root, () => undefined)).rejects.toThrow("clean checkout")
  const clean = await fixture()
  const controller = new AbortController()
  controller.abort(new Error("cancelled feasibility"))
  await expect(
    runPlanPreflight(clean.plan, clean.root, () => undefined, controller.signal),
  ).rejects.toThrow("cancelled feasibility")
  await runPlanPreflight({ ...clean.plan, preflightChecks: undefined }, clean.root, () => undefined)
})

async function savedRun(root: string) {
  const base = await gitOk(root, ["rev-parse", "HEAD"])
  const integrationWorktree = join(slugDir(root, SLUG), "wt/plan")
  const planBranch = `plan/${SLUG}`
  await gitOk(root, ["worktree", "add", "-b", planBranch, integrationWorktree, "HEAD"])
  await saveCheckpoint(root, {
    slug: SLUG,
    planDir: `docs/plans/${SLUG}`,
    baseBranch: "main",
    base: base.trim(),
    phase: "failed",
    planBranch,
    integrationWorktree,
    startedAt: 0,
    updatedAt: 0,
    tasks: {},
  })
}

test("repair cannot accept a consistent saved run whose unstarted task remains infeasible", async () => {
  const { root } = await fixture("test 24 -ge 31")
  await savedRun(root)
  await verifyFactoryRunRecovery(root, SLUG)
  await expect(verifyRepairFeasibility(root, SLUG)).rejects.toThrow("Plan feasibility failed")
  const h = repairSessionHarness(root)
  h.api.environment = () => Promise.resolve()
  h.sessions.set("coordinator", { title: "coordinator" })
  const driver = new RepairDriver({
    api: h.api,
    root,
    parentId: "coordinator",
    brief: "Repair every pending task",
    config: { ...parseFactoryConfig('base_branch="main"'), integrationReviewIterations: 1 },
    models,
    turns: { retries: 1, backoffMs: 1 },
  })
  expect(await driver.advance("", signal())).toMatchObject({ stage: "review" })
  const outcome = await driver.advance("", signal())
  expect(outcome.outcome?.ok).toBe(false)
  expect(outcome.evidence).toContain("Plan feasibility failed")
  await driver.dispose()
})

test("repair executes passing baseline witnesses without pretending pending product work is done", async () => {
  const { root } = await fixture("test 55 -ge 31")
  await verifyRepairFeasibility(root, SLUG)
  await savedRun(root)
  await verifyRepairFeasibility(root, SLUG)
  const plan = await loadPlan(join(root, "docs/plans", SLUG))
  expect(plan.tasks[0].status).toBe("todo")
  expect(plan.tasks[0].mergedAs).toBe("")
})
