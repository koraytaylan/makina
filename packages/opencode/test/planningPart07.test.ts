import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fixtureScratchRoot } from "@makina/core/execution.ts"
import { gitOk } from "@makina/core/git.ts"
import { currentBranch, revParse } from "@makina/core/gitRepository.ts"
import { statusClean } from "@makina/core/gitStatus.ts"
import { noop } from "@makina/core/noop.ts"
import { Planning } from "@makina/core/planning.ts"
import { approvePlanningBranch } from "@makina/core/planningApproval.ts"
import { numberPlanBriefs } from "@makina/core/planningBriefs.ts"
import { PlanningPool } from "@makina/core/planningPool.ts"
import { listPlanningRecords } from "@makina/core/planningRecords.ts"
import type { PlanBrief } from "@makina/core/planningTypes.ts"
import { assignEnv, captureEnv } from "@makina/core/test/env.ts"
import { removeFixtures } from "@makina/core/test/execution.ts"
import { mathRepository } from "@makina/core/test/planFixture.ts"
import { neutralView } from "./neutralSession.ts"
import { PlanningApi } from "./planningApi.ts"
import { signal } from "./planningApiState.ts"

const TEST_TIMEOUT_MS = 30_000
const REVIEW_ROUNDS = 3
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

test(
  "approval accepts unrelated base advances but refuses plan-number conflicts without base mutation",
  async () => {
    const root = await fixture()
    const { planner } = plannerFor(root)
    await author(planner, [briefs[0]])
    await writeFile(join(root, "unrelated.txt"), "base advance")
    await gitOk(root, ["add", "unrelated.txt"])
    await gitOk(root, ["commit", "-qm", "chore: unrelated base work"])
    expect(await approvePlanningBranch(root, "math-tools")).toContain("squash-merged")
    expect(await readFile(join(root, "unrelated.txt"), "utf8")).toBe("base advance")
    const second = plannerFor(root)
    await author(second.planner, [briefs[0]])
    await mkdir(join(root, "docs", "plans", "0002-other"))
    await writeFile(
      join(root, "docs", "plans", "0002-other", "PLAN.md"),
      "# Existing external plan",
    )
    await gitOk(root, ["add", "docs/plans/0002-other/PLAN.md"])
    await gitOk(root, ["commit", "-qm", "docs: another plan"])
    const before = await revParse(root, "HEAD")
    await expect(approvePlanningBranch(root, "math-tools-2")).rejects.toThrow("numbers collide")
    expect(await revParse(root, "HEAD")).toBe(before)
    expect(await statusClean(root)).toBe(true)
  },
  TEST_TIMEOUT_MS,
)

test("cancelling a just-awakened waiter hands its slot to the next worker", async () => {
  const pool = new PlanningPool(1)
  const release = await pool.acquire(signal())
  const cancelled = new AbortController()
  const first = pool.acquire(cancelled.signal)
  const second = pool.acquire(signal())
  release()
  cancelled.abort(new Error("cancel after wake"))
  await expect(first).rejects.toThrow("cancel after wake")
  const releaseSecond = await second
  releaseSecond()
})

test(
  "invalid decomposition can be corrected without repeating discovery or creating stray branches",
  async () => {
    const root = await fixture()
    const { planner, api } = plannerFor(root)
    await planner.execute("main", { action: "discover", objective: "math" }, signal())
    await expect(
      planner.execute(
        "main",
        { action: "author", slug: "too-many-words-here", plans: [briefs[0]] },
        signal(),
      ),
    ).rejects.toThrow("one to three")
    expect(await listPlanningRecords(root)).toEqual([])
    await planner.execute(
      "main",
      { action: "author", slug: "math-tools", plans: [briefs[0]] },
      signal(),
    )
    expect(
      api.prompts.filter((text) => text.includes("discovery architect for Makina")),
    ).toHaveLength(1)
    expect(
      numberPlanBriefs([{ ...briefs[0], slug: "a-long-descriptive-plan-name" }], [])[0].slug,
    ).toBe("0001-a-long-descriptive-plan-name")
  },
  TEST_TIMEOUT_MS,
)

test(
  "squash conflicts are isolated and never leave the invoking base dirty",
  async () => {
    const root = await fixture()
    const { planner } = plannerFor(root)
    await author(planner, [briefs[0]])
    const path = join(root, "docs", "plans", "0001-math-core")
    await mkdir(path, { recursive: true })
    await writeFile(join(path, "PLAN.md"), "# Conflicting user plan\n")
    await gitOk(root, ["add", "docs/plans/0001-math-core/PLAN.md"])
    await gitOk(root, ["commit", "-qm", "docs: conflicting user plan"])
    const before = await revParse(root, "HEAD")
    await expect(approvePlanningBranch(root, "math-tools")).rejects.toThrow("conflicts")
    expect(await revParse(root, "HEAD")).toBe(before)
    expect(await statusClean(root)).toBe(true)
    expect(await readFile(join(path, "PLAN.md"), "utf8")).toBe("# Conflicting user plan\n")
  },
  TEST_TIMEOUT_MS,
)

test(
  "authoring preserves the user's active branch and staged work, forwarding request files only to architects",
  async () => {
    const root = await fixture()
    await gitOk(root, ["switch", "-c", "user-work"])
    await writeFile(join(root, "user.txt"), "preserve staged user work")
    await gitOk(root, ["add", "user.txt"])
    const before = await revParse(root, "HEAD")
    const { planner, api } = plannerFor(root)
    planner.begin("main", {
      files: [{ uri: "file:///source/goal.md", mention: { start: 0, end: 4, text: "goal" } }],
    })
    await author(planner, [briefs[0]], "main")
    expect(await currentBranch(root)).toBe("user-work")
    expect(await revParse(root, "HEAD")).toBe(before)
    expect(await gitOk(root, ["diff", "--cached", "--name-only"])).toBe("user.txt\n")
    expect(await readFile(join(root, "user.txt"), "utf8")).toBe("preserve staged user work")
    expect(api.files).toEqual([
      [{ uri: "file:///source/goal.md", mention: undefined }],
      [{ uri: "file:///source/goal.md", mention: undefined }],
    ])
    expect(api.fileTitles.map((title) => title.split(" · ")[0])).toEqual([
      "Architect: planning discovery",
      "Architect: 0001-math-core",
    ])
    await expect(approvePlanningBranch(root, "math-tools")).rejects.toThrow(
      `approval requires the configured base branch main checked out in ${root}`,
    )
  },
  TEST_TIMEOUT_MS,
)

test(
  "findings of earlier review rounds stay in every later correction pass and plan review",
  async () => {
    const root = await fixture()
    const path = join(root, ".makina/factory.toml")
    const config = await readFile(path, "utf8")
    await writeFile(
      path,
      config.replace("plan_critic_iterations = 2", `plan_critic_iterations = ${REVIEW_ROUNDS}`),
    )
    await gitOk(root, ["add", ".makina/factory.toml"])
    await gitOk(root, ["commit", "-qm", "test: three plan review rounds"])
    const { planner, api } = plannerFor(root)
    api.controls.add("rejectPlanTwice")
    await author(planner, [briefs[0]])
    const corrections = api.prompts.filter(
      (text) => text.includes("You are the architect OWNER") && !text.includes("Initial authoring"),
    )
    expect(corrections).toHaveLength(2)
    // The first correction answers the first finding; no earlier round exists yet.
    expect(corrections[0]).toContain("Clarify the public addition interface.")
    expect(corrections[0]).not.toContain("Findings of earlier review rounds")
    // The second correction answers the second finding and still carries the first, once.
    expect(corrections[1]).toContain("Name the rounding rule in every task packet.")
    expect(corrections[1]).toContain(
      "Findings of earlier review rounds; each must stay corrected in every file its claim, design or number appears in:\n- Clarify the public addition interface.",
    )
    expect(corrections[1].split("Clarify the public addition interface.")).toHaveLength(2)
    const planReviews = api.prompts.filter((text) => text.includes("Review ONLY docs/plans/"))
    expect(planReviews).toHaveLength(REVIEW_ROUNDS)
    expect(planReviews[1]).not.toContain("Findings of earlier review rounds")
    expect(planReviews[2]).toContain("Findings of earlier review rounds")
    expect(planReviews[2]).toContain("Name the rounding rule in every task packet.")
  },
  TEST_TIMEOUT_MS,
)
