import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fixtureScratchRoot } from "@makina/core/execution.ts"
import { gitOk } from "@makina/core/git.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { statusClean } from "@makina/core/gitStatus.ts"
import { noop } from "@makina/core/noop.ts"
import { Planning } from "@makina/core/planning.ts"
import { approvePlanningBranch } from "@makina/core/planningApproval.ts"
import { listPlanningRecords } from "@makina/core/planningRecords.ts"
import type { PlanBrief } from "@makina/core/planningTypes.ts"
import { initialPlanningIssues } from "@makina/core/planningValidation.ts"
import { assignEnv, captureEnv } from "@makina/core/test/env.ts"
import { removeFixtures } from "@makina/core/test/execution.ts"
import { mathRepository, taskFixture } from "@makina/core/test/planFixture.ts"
import { neutralView } from "./neutralSession.ts"
import { PlanningApi } from "./planningApi.ts"
import { signal } from "./planningApiState.ts"

const TEST_TIMEOUT_MS = 30_000
const roots: string[] = []
const planners: Planning[] = []
const briefs: PlanBrief[] = [
  { slug: "math-core", objective: "Provide integer addition", dependsOn: [] },
  { slug: "math-ui", objective: "Display the addition result", dependsOn: ["math-core"] },
]

const restoreEnv = captureEnv(["XDG_STATE_HOME"])
let stateHome = ""

// Planning worktrees, records and approval locks live under a private state home, never the user's.
// Resolved so worktree path checks hold behind a symlinked fixture root.
beforeEach(async () => {
  await mkdir(fixtureScratchRoot(), { recursive: true })
  stateHome = await realpath(await mkdtemp(join(fixtureScratchRoot(), "planning-state-")))
  assignEnv("XDG_STATE_HOME", stateHome)
})

afterEach(async () => {
  await Promise.all(planners.splice(0).map((planner) => planner.dispose()))
  // Walking the state home also removes its planning worktrees' build directories.
  await removeFixtures([...roots.splice(0), stateHome])
  restoreEnv()
})

async function fixture(concurrency = 1): Promise<string> {
  await mkdir(fixtureScratchRoot(), { recursive: true })
  const root = await mkdtemp(join(fixtureScratchRoot(), "planning-test-"))
  roots.push(root)
  await mathRepository(
    root,
    `base_branch = "main"\nconcurrency = ${concurrency}\n[models]\narchitect = "test/architect#high"\nreviewer = "test/reviewer#medium"\n[caps]\nplan_critic_iterations = 2\nintegration_review_iterations = 2\n`,
  )
  return root
}

function plannerFor(root: string): { api: PlanningApi; planner: Planning } {
  const api = new PlanningApi(root)
  const planner = new Planning(neutralView(api), () => Promise.resolve(true), noop, {
    toolCalling: "code-mode",
  })
  api.planner = planner
  planners.push(planner)
  return { api, planner }
}

async function author(
  planner: Planning,
  plans = briefs,
  sessionId: string = crypto.randomUUID(),
): Promise<unknown> {
  await planner.execute(sessionId, { action: "discover", objective: "Build math" }, signal())
  return planner.execute(sessionId, { action: "author", slug: "math-tools", plans }, signal())
}

/** The authoring feedback that restores math-ui's agreed prerequisite after a drift. */
const RESTORE_MATH_UI_DEPENDENCIES = 'Restore agreed plan dependencies: ["0001-math-core"]'

test(
  "an architect pass that drifts from the agreed dependencies spends a round restoring them",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add("driftDependencies")
    const result = (await author(planner)) as { branch: string; reviewedCommit: string }
    const uiPrompts = api.prompts.filter((text) =>
      text.includes("OWNER of docs/plans/0002-math-ui/"),
    )
    expect(uiPrompts).toHaveLength(2)
    expect(uiPrompts[0]).not.toContain(RESTORE_MATH_UI_DEPENDENCIES)
    expect(uiPrompts[1]).toContain(RESTORE_MATH_UI_DEPENDENCIES)
    // The restored plan's first review audits it fully: no reviewer saw the drifted pass.
    const uiReviews = api.prompts.filter((text) =>
      text.includes("Review ONLY docs/plans/0002-math-ui/"),
    )
    expect(uiReviews).toHaveLength(1)
    expect(uiReviews[0]).toContain("Initial independent review of this scope.")
    expect(uiReviews[0]).not.toContain("corrective pass")
    const [record] = await listPlanningRecords(root)
    expect(record.readyOid).toBe(result.reviewedCommit)
    expect(
      await gitOk(root, ["show", `${result.reviewedCommit}:docs/plans/0002-math-ui/PLAN.md`]),
    ).toContain('depends_on: ["0001-math-core"]')
  },
  TEST_TIMEOUT_MS,
)

test(
  "a dependency restoration round counts against the plan review budget",
  async () => {
    const root = await fixture()
    const path = join(root, ".makina/factory.toml")
    const config = await readFile(path, "utf8")
    await writeFile(
      path,
      config.replace("plan_critic_iterations = 2", "plan_critic_iterations = 1"),
    )
    await gitOk(root, ["add", ".makina/factory.toml"])
    await gitOk(root, ["commit", "-qm", "test: single plan review round"])
    const { planner, api } = plannerFor(root)
    api.controls.add("driftDependencies")
    await expect(author(planner)).rejects.toThrow(
      `plan review budget exhausted for 0002-math-ui: ${RESTORE_MATH_UI_DEPENDENCIES}`,
    )
    expect((await listPlanningRecords(root))[0].readyOid).toBeUndefined()
  },
  TEST_TIMEOUT_MS,
)

test.each([
  ["missingTaskChecks", "must declare approved lightweight checks"],
  ["missingGroupChecks", "must declare integration checks"],
])(
  "planning cannot approve an unexecutable proof route: %s",
  async (control, message) => {
    const root = await fixture()
    const before = await revParse(root, "HEAD")
    const { planner, api } = plannerFor(root)
    api.controls.add(control)
    await expect(author(planner, [briefs[0]])).rejects.toThrow(message)
    expect(await revParse(root, "HEAD")).toBe(before)
    expect((await listPlanningRecords(root))[0].readyOid).toBeUndefined()
  },
  TEST_TIMEOUT_MS,
)

test("new plans refuse a gated task even when another task is runnable", async () => {
  const root = await fixture()
  const dir = join(root, "docs", "plans", "0001-math-core")
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, "STATUS.md"), "---\nstatus: todo\n---\n")
  const task = taskFixture({
    file: "0101-addition",
    id: "addition",
    title: "Add integer addition",
    touches: ["src/math.ts"],
    doneWhen: "`bun run checks/math.ts` passes [INV-1]",
    checks: [{ name: "addition", command: "bun run checks/math.ts", scope: "task" }],
  })
  const plan = {
    dir,
    relPath: dir,
    slug: "0001-math-core",
    dependsOn: [],
    status: "todo" as const,
    scope: "",
    architecture: "",
    tasks: [task, { ...task, file: "0102-owner", id: "owner", gated: true }],
    checks: [{ name: "group", command: "git diff --check", scope: "integration" as const }],
  }
  expect((await initialPlanningIssues(plan))[0]).toContain(
    "authored plans may contain only unattended factory implementation",
  )
})

test(
  "planning rejects proof-name conflicts with the invoking repository configuration",
  async () => {
    const root = await fixture()
    const path = join(root, ".makina/factory.toml")
    await writeFile(
      path,
      `${await readFile(path, "utf8")}\n[[gates]]\nname = "group"\ncommand = "bun run test"\nscope = "integration"\n`,
    )
    await gitOk(root, ["add", ".makina/factory.toml"])
    await gitOk(root, ["commit", "-qm", "test: conflicting gate fixture"])
    const { planner } = plannerFor(root)
    await expect(author(planner, [briefs[0]])).rejects.toThrow("check 'group' conflicts")
    expect((await listPlanningRecords(root))[0].readyOid).toBeUndefined()
  },
  TEST_TIMEOUT_MS,
)

test(
  "failed or mutating reviews never mark a branch ready and retain committed work",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    api.controls.add("failReview")
    await expect(author(planner, [briefs[0]])).rejects.toThrow("budget exhausted")
    expect((await listPlanningRecords(root))[0].readyOid).toBeUndefined()
    // The last findings stay in the record, so the repair that follows knows what to correct.
    expect((await listPlanningRecords(root))[0].unresolved).toContain(
      "Clarify the public addition interface.",
    )
    await expect(approvePlanningBranch(root, "math-tools")).rejects.toThrow(
      "not independently reviewed",
    )
    expect(await statusClean(root)).toBe(true)
    expect(api.interrupted).toHaveLength(api.sessions.size)
  },
  TEST_TIMEOUT_MS,
)

test(
  "read-only architect mutations and malformed verdicts fail closed",
  async () => {
    await Promise.all(
      (["mutateReview", "malformedReview"] as const).map(async (mode) => {
        const root = await fixture()
        const { planner, api } = plannerFor(root)
        api.controls.add(mode)
        await expect(author(planner, [briefs[0]])).rejects.toThrow()
        expect((await listPlanningRecords(root))[0].readyOid).toBeUndefined()
      }),
    )
  },
  TEST_TIMEOUT_MS,
)

test(
  "approval refuses uncommitted plan records, dirty or stale branches, and other base work is preserved",
  async () => {
    const root = await fixture()
    const { planner } = plannerFor(root)
    await author(planner, [briefs[0]])
    const [record] = await listPlanningRecords(root)
    await writeFile(join(root, "user.txt"), "keep")
    const mine = join(root, "docs", "plans", "0009-mine")
    await mkdir(mine, { recursive: true })
    await writeFile(join(mine, "PLAN.md"), "# Mine\n")
    await expect(approvePlanningBranch(root, record.branch)).rejects.toThrow(
      "the plan records under docs/plans have uncommitted changes",
    )
    await rm(mine, { recursive: true })
    expect(await readFile(join(root, "user.txt"), "utf8")).toBe("keep")
    await writeFile(join(record.directory, "docs", "plans", "0001-math-core", "STATUS.md"), "dirty")
    await expect(approvePlanningBranch(root, record.branch)).rejects.toThrow("dirty")
    await gitOk(record.directory, ["add", "docs/plans/0001-math-core/STATUS.md"])
    await gitOk(record.directory, ["commit", "-qm", "docs: manual change"])
    await expect(approvePlanningBranch(root, record.branch)).rejects.toThrow(
      "not independently reviewed",
    )
  },
  TEST_TIMEOUT_MS,
)
